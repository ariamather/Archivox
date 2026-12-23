import type { StoredAgentReceipt } from "./agentWrites.ts";
import type { EditReceipt } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { checkedUnitReceipt, siteUnitKey, unitEvidenceError, wireSiteUnit, type UnitIndex, type SiteUnitWrite } from "./siteUnitEvidence.ts";
import type { SiteProposalWrite } from "./siteProposal.ts";
import type { DesktopAgentEvent } from "./desktopAdapter.ts";
import {
  type StudioProjectWriteScope, type StudioProjectLifecycle, isScopeCurrent, type StudioProjectWriteFacts,
  type StudioProjectWebPolicy, type ProjectLiveScope, type ProjectLiveOperation,
  type StudioProjectReceiptScope, type StudioAgentRequestQuery, type StudioAgentEvidenceSelector,
  type ProjectLiveWriteIntent, invalidStudioProjectOperation, studioProjectScope, matchStudioProjectOperation,
  sameStudioProjectCreation, checkProjectLiveScope, agentEvidenceAddress, agentOperationRequestKey,
  type ProjectLiveRecoveryScope, AgentEvidenceProjectUnreadable, projectLiveIdbProjectIds,
} from "./scope.ts";
import {
  type ProjectRecordDraftCopyScope, type ProjectRecordDraftCopyCapture, verifyProjectRecordDraftCopyCurrent,
  type CapturedWrite, type StudioProjectDraftCopyScope, type ProjectRecordCreateInput,
  type ProjectStorageDraftCopy, type ProjectRecordCreateSource, type ProjectRecordImportSource,
  type StudioProjectDraftCopyAuthority, captureProjectRecordCreate, prepareProjectRecordCreate,
  captureProjectRecordDraftCopy, prepareProjectRecordDraftCopy, openConsentedLegacyImport,
  LegacyProjectConversionError, prepareProjectRecordImport,
} from "./edits.ts";
import {
  type StoredPin, readRow, projectRecordStores as s, recordTx, type StoredHead, type StoredRecord, readIndex,
} from "./idbPrimitives.ts";
import {
  type ProjectStagedDraftSource, type ProjectRecordRef, type Commit, type ProjectHead, type ProjectRecordStore,
  type ProjectRecordStoreExtension, type Expected, type Stage, type ProjectCommitResult, type ProjectRecovery,
  type ProjectCommitReceipt, sameProjectExpected, projectHeadToken, encodeProjectCommitReceipt,
  workflowReceiptRowDigest, MAX_PROJECT_RESULT_BYTES, sameProjectGuard, encodeProjectCommit, isHash,
  decodeProjectCommitReceipt, matchesProjectReceipt, openProjectRecordReader, bindPinnedProjectRecordReader,
} from "./records.ts";
import {
  type Hash, type RecordRef, sha256Hex, parseCanonicalJson, sameRecordRef, recordRef,
} from "../../../../packages/project-file/src/v6Records.ts";
import {
  ProjectRecordsIdb, sameOwnedPreflightPin, type ProjectWriteContext, indexedProjectWorkflowGuard, liveHead,
  openProjectLiveIdbConnection, type ProjectRecordsIdbAuthority, checkedRecord, type AgentResultLookup,
  agentResultKey,
} from "./idb.ts";
import { PROJECT_DATABASE_NAME } from "../projectIdb.ts";
import {
  projectLiveIdbLookups, type ProjectLivePreparationSession, type ProjectLiveSideStore,
  type ProjectLiveSideRows, type ProjectLiveSides, type ProjectLiveWorkflowState, createProjectLiveSidesDesktop,
  createProjectLiveSidesIdb, type ProjectLiveReader, type ProjectLivePinLookups, bindProjectLiveReader,
  projectLiveDesktopLookups, planWithProjectLivePin,
} from "./session.ts";
import {
  ensureProjectLiveIdbMigration, ProjectLiveIdbReadOnly, openProjectMigrationIdb,
  type LegacyReadOnlyReason, type ProjectMigrationSession, type ProjectMigrationResult,
  StaleLegacyProjectSource, openProjectMigrationBridge,
} from "./migration.ts";
import type { ProjectCreationKey } from "../projectPersistenceProtocol.ts";
import {
  type ProjectRecordPreparationOptions, prepareProjectRecordWrite, type WithReaderPin,
  type ProjectRecordCommitPlan, type WithSuccessor, bindProjectSuccessor, submitWithProjectSuccessor,
  type ProjectRecordPreparationSession,
} from "./commit.ts";
import { type ProjectAssetWriteBinding, validateImportedProjectOriginal } from "./assets.ts";
import {
  type ProjectRecordEditFacts, type StudioProjectEdit, type PreparedProjectLiveWrite, type ProjectLivePlan,
  studioEditMutation, prepareStudioProjectEdit, type PreparedProjectPinWrite,
} from "./prepareEdit.ts";
import {
  type ByteSource, DEFAULT_V6_FILE_LIMITS, WEB_V6_FILE_LIMITS,
} from "../../../../packages/project-file/src/v6Container.ts";
import type { NativeProjectSource, NativeProjectImportRequest } from "./streams.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index.ts";
import type { ExecutionReceipt } from "../workflowExecutionStorage.ts";
import {
  type DesktopCommitSource, desktopRecords, type DesktopProjectListing, getDesktopProjectRecordStore,
} from "./desktopAdapter.ts";
import { type OpenedV6Project, openProject as openProjectFile } from "../../../../packages/project-file/src/v6Project.ts";
import { getNativeBridge, type NativeBridge } from "../nativeBridge.ts";
import { freezeHistoryValue } from "../../../../packages/core/src/historySteps.ts";
import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { preparePersistenceRecordWrite } from "../projectPersistenceWorker.ts";

const encoder = new TextEncoder();

type VerificationScope = StudioProjectWriteScope & ProjectRecordDraftCopyScope;

export type ProjectIdbDraftPublication = Readonly<{
  pin: StoredPin; source: ProjectStagedDraftSource;
  readRecord(hash: Hash, ref: RecordRef | null, signal?: AbortSignal): ReturnType<ProjectRecordsIdb["readPinRecord"]>;
  assertCurrent(): Promise<void>;
  checkPin(row: StoredPin | undefined, now: number): void;
}>;

function invalid(reason: string): never { throw new Error("Invalid IndexedDB Save Copy " + reason); }

async function draftPublication(reader: ProjectRecordsIdb, capture: ProjectRecordDraftCopyCapture,
  scope: VerificationScope): Promise<ProjectIdbDraftPublication> {
    const { proof } = capture;
    const { pinId, projectId, expected } = proof.source;
    const pin = reader.checkedPin(await readRow<StoredPin>(reader.db, s.pins, pinId));
    const stop = scope.signal;
    const checkPin = (row: StoredPin | undefined, now: number) => {
      scope.verifyDrafts();
      if (!reader.authority.canReadProject(projectId)) invalid("source closed");
      if (!row || row.expiresAt <= now || !sameOwnedPreflightPin(row, { ...pin, expiresAt: row.expiresAt })) invalid("source pin");
    };
    const readRecord: ProjectIdbDraftPublication["readRecord"] = async (hash, ref, signal) => {
      const result = await reader.readPinRecord(pinId, hash, ref, signal ? AbortSignal.any([signal, stop]) : stop, pin);
      scope.signal.throwIfAborted();
      return result;
    };
    const records = { projectId, expected, read: async (ref: RecordRef, signal?: AbortSignal) => (await readRecord(ref.hash, ref, signal)).raw,
      async lookupWorkflow(hash: Hash, signal?: AbortSignal) {
        const { header, raw } = await readRecord(hash, null, signal);
        if (header.type !== 10) invalid("workflow record type");
        return { header: header as ProjectRecordRef<10>, raw };
      } };
    return { pin, source: { projectId: proof.projectId, opId: proof.opId, snapshot: proof.authority.snapshot, records }, readRecord, assertCurrent: () => verifyProjectRecordDraftCopyCurrent(capture), checkPin };
}

export function studioProjectWebAuthority(lifecycle: StudioProjectLifecycle): ProjectLiveIdbAuthority {
  const { web } = lifecycle;
  return Object.freeze({
    principal: crypto.randomUUID(), observeKey: web?.observeKey, canReadProject: (id: string) => isScopeCurrent(lifecycle) && web?.canReadProject(id) === true,
    creationAuthority: (opId: string) => isScopeCurrent(lifecycle) && web?.canReadCreation?.(opId) === true
      ? { opId, origin: "agent" as const, read: true, write: false } : null,
  });
}

function writeContext(facts: StudioProjectWriteFacts, captured: CapturedWrite, input: Commit) {
  const { projectId, opId, origin, edit, libraryAction, agent, creation, activeWorkflow } = facts;
  const { draftCopy, source } = captured;
  const snapshot = draftCopy ? { ...draftCopy.proof.authority, displayTitleBefore: draftCopy.capture.displayTitleBefore } : source?.authority;
  const path = source && "pathRefs" in source ? { refs: source.pathRefs, nodeIds: source.nodeIds } : undefined;
  const append = captured.edit?.append;
  const context: ProjectWriteContext = {
    authority: { projectId, opId, origin, read: true, write: true, route: libraryAction?.kind ?? "project" },
    libraryAction: libraryAction ?? null, agent, snapshot, path, draftCopy, siteUnit: facts.siteUnit, siteProposal: facts.siteProposal,
    creation: creation && { opId: creation.opId, origin, read: true, write: true },
    edit: edit && { manualTarget: edit.manualTarget, workflow: edit.workflow && { ...edit.workflow, digest: input.digest } },
    append: append ? { expected: input.expected, step: append.step, stepBytes: append.stepBytes } : undefined,
  };
  return { context, edit: { ...edit, origin, activeWorkflow, session: edit?.session ?? null, manualTarget: edit?.manualTarget ?? null, workflow: context.edit?.workflow ?? null } };
}

export type ProjectLiveIdbFacts = Readonly<{ head: ProjectHead | null; activeWorkflow: Commit["guard"] }>;

export type ProjectLiveIdbReads = Pick<ProjectRecordStore, "getRecords" | "release"> &
  Pick<ProjectRecordStoreExtension, "getWorkflowRecord" | "renewPin" | "creationReceipt"> & Pick<ProjectRecordsIdb, "pin">;

/** The production browser binding. Project data is read and published through the v3 record store. */
export class ProjectLiveIdb {
  readonly reads: ProjectLiveIdbReads;
  readonly #reader: ProjectRecordsIdb;

  readonly db: IDBDatabase;
  readonly signal: AbortSignal;
  readonly authority: ProjectLiveIdbAuthority;
  constructor(db: IDBDatabase, signal: AbortSignal, authority: ProjectLiveIdbAuthority) {
    this.db = db;
    this.signal = signal;
    this.authority = authority;
    if (db.name !== PROJECT_DATABASE_NAME || db.version !== 3) throw new Error("Invalid live project database.");
    const r = this.#reader = new ProjectRecordsIdb(db, {
      ...authority, canStage: () => false, canReadProject: id => !signal.aborted && authority.canReadProject(id),
    });
    this.reads = Object.freeze({ pin: r.pin.bind(r), getRecords: r.getRecords.bind(r), release: r.release.bind(r), renewPin: r.renewPin.bind(r), getWorkflowRecord: r.getWorkflowRecord.bind(r), creationReceipt: r.creationReceipt.bind(r) });
  }

  #signal(signal?: AbortSignal) { return signal ? AbortSignal.any([signal, this.signal]) : this.signal; }

  lookups(pinId: string) { return projectLiveIdbLookups(this.#reader, pinId); }

  async draftCopy(capture: ProjectRecordDraftCopyCapture, scope: StudioProjectDraftCopyScope) {
    return { capture, proof: capture.proof, publication: await draftPublication(this.#reader, capture, scope) };
  }

  async readHead(projectId: string, signal?: AbortSignal): Promise<ProjectHead | null> {
    const stop = this.#signal(signal);
    stop.throwIfAborted();
    if (!this.authority.canReadProject(projectId)) return null;
    const head = await this.#reader.readHead(projectId);
    stop.throwIfAborted();
    if (head) return head;
    await ensureProjectLiveIdbMigration(this.db, projectId, stop);
    return this.#reader.readHead(projectId);
  }

  /** Recover the original source of a legacy project whose migration reported a supported read-only reason. */
  async readLegacySource(projectId: string, signal?: AbortSignal) {
    const stop = this.#signal(signal);
    stop.throwIfAborted();
    if (!this.authority.canReadProject(projectId)) return null;
    try { await ensureProjectLiveIdbMigration(this.db, projectId, stop); }
    catch (error) {
      if (!(error instanceof ProjectLiveIdbReadOnly)) throw error;
      if (!this.authority.canReadProject(projectId)) return null;
      const session = await openProjectMigrationIdb(this.db, projectId, { signal: stop });
      const source = await session.readSource();
      stop.throwIfAborted();
      return this.authority.canReadProject(projectId) ? source : null;
    }
    return null;
  }

  /** Read a verified head and the exact run slot for it, including archived state or proven absence. */
  async readFacts(projectId: string, signal?: AbortSignal): Promise<ProjectLiveIdbFacts> {
    const stop = this.#signal(signal);
    if (!this.authority.canReadProject(projectId)) throw new Error("Project capture is no longer authorized.");
    await ensureProjectLiveIdbMigration(this.db, projectId, stop);
    stop.throwIfAborted();
    return recordTx(this.db, [s.heads, s.sides], "readonly", (work, done) => {
      const stored = work.get<StoredHead>(s.heads, projectId);
      const guard = indexedProjectWorkflowGuard(work, projectId);
      work.after([stored, ...guard.requests], () => guard.read(activeWorkflow =>
        done({ head: liveHead(stored.result), activeWorkflow })));
    });
  }

  /** Migrate visible legacy projects one at a time. Surface supported read-only reasons with their IDs. */
  async listHeads(signal?: AbortSignal): Promise<Readonly<{ heads: ProjectHead[]; readOnly: ProjectLiveIdbReadOnly[]; }>> {
    const stop = this.#signal(signal);
    const readOnly: ProjectLiveIdbReadOnly[] = [];
    for await (const id of projectLiveIdbProjectIds(this.db, "projects", stop)) {
      this.authority.observeKey?.(id);
      if (!this.authority.canReadProject(id)) continue;
      try { await ensureProjectLiveIdbMigration(this.db, id, stop); }
      catch (error) {
        if (!(error instanceof ProjectLiveIdbReadOnly)) throw error;
        readOnly.push(error);
      }
    }
    const heads: ProjectHead[] = [];
    for await (const id of projectLiveIdbProjectIds(this.db, s.heads, stop)) {
      this.authority.observeKey?.(id);
      const head = await this.#reader.readHead(id);
      stop.throwIfAborted();
      if (head) heads.push(head);
    }
    return { heads, readOnly: readOnly.filter(({ projectId }) => this.authority.canReadProject(projectId)) };
  }

  async beginWrite(projectId: string, expected: Expected | null, scope: ProjectLiveWriteScope) {
    const { facts, resources } = scope.web!;
    const { opId, origin } = facts;
    const operation = await this.openOperation({
      projectId, opId, origin, signal: scope.signal, canWrite: () => isScopeCurrent(scope), facts, resources,
    });
    // IndexedDB replays the full snapshot and builds its history indexes under
    // the same sealed stage lease. Renewing a reader pin cannot extend it.
    const snapshot = facts.mutation.kind === "create" || facts.mutation.kind === "replace";
    const lease = await operation.beginStage(scope.expiresAt ?? Date.now() + (snapshot ? 600_000 : 120_000));
    return { operation, expected, lease };
  }

  async openOperation(access: ProjectLiveIdbOperationAuthority): Promise<ProjectLiveIdbOperation> {
    await ensureProjectLiveIdbMigration(this.db, access.projectId, this.#signal(access.signal));
    return new ProjectLiveIdbOperation(this.db, this.signal, this.authority, access);
  }

  collect(maxRecords: number, signal?: AbortSignal) { return this.#reader.collect(maxRecords, this.#signal(signal)); }
}

export async function openProjectLiveIdb(authority: ProjectLiveIdbAuthority): Promise<ProjectLiveIdb> {
  const connection = await openProjectLiveIdbConnection();
  connection.signal.throwIfAborted();
  return new ProjectLiveIdb(connection.db, connection.signal, Object.freeze({ ...authority }));
}

export type ProjectLiveIdbAuthority = Pick<ProjectRecordsIdbAuthority, "principal" | "canReadProject" | "creationAuthority"> &
  Pick<StudioProjectWebPolicy, "observeKey">;

type Operation = Pick<Commit, "projectId" | "opId" | "origin">;

type ProjectLiveIdbOperationAuthority = Operation & {
  signal: AbortSignal;
  canWrite(): boolean;
  facts?: StudioProjectWriteFacts; resources?: Resources; creation?: ProjectCreationKey;
};

type PreparationStore = Pick<ProjectRecordStore, "readHead" | "pin" | "getRecords" | "release" | "stage" | "seal"> &
  Pick<ProjectRecordStoreExtension, "renewPin" | "renewStage" | "getWorkflowRecord">;

/** One write owns a stage. Only the publication transaction changes the visible head. */
export class ProjectLiveIdbOperation {
  readonly store: PreparationStore;
  readonly signal: AbortSignal;
  readonly #records: ProjectRecordsIdb;
  readonly #access: ProjectLiveIdbOperationAuthority;
  #context?: ReturnType<typeof writeContext>;

  constructor(db: IDBDatabase, lifetime: AbortSignal, owner: ProjectLiveIdbAuthority, access: ProjectLiveIdbOperationAuthority) {
    this.#access = access;
    const { projectId, opId, origin, facts, resources, creation } = access;
    this.signal = AbortSignal.any([lifetime, access.signal]);
    const r = this.#records = new ProjectRecordsIdb(db, {
      ...owner,
      context: () => this.#context?.context ?? {
        authority: { projectId, opId, origin, read: true, write: false, route: "project" }, libraryAction: null,
        creation: creation && { opId: creation.opId, origin, read: true, write: false } },
      canStage: () => !this.signal.aborted && (facts !== undefined || access.canWrite()), canUseLease: lease => lease.projectId === projectId && lease.opId === opId,
      editAuthority: () => this.#context!.edit, readShrinkProof: facts?.readShrinkProof,
      lookupSnapshotRecipe(query) {
        const source = resources?.source;
        return source && "lookupSnapshotRecipe" in source ? source.lookupSnapshotRecipe(query) : null;
      },
    });
    this.store = { readHead: r.readHead.bind(r), pin: r.pin.bind(r), getRecords: r.getRecords.bind(r), release: r.release.bind(r), stage: r.stage.bind(r), seal: r.seal.bind(r), renewPin: r.renewPin.bind(r), renewStage: r.renewStage.bind(r), getWorkflowRecord: r.getWorkflowRecord.bind(r) };
  }

  async beginStage(expiresAt: number) {
    const { projectId, opId } = this.#access;
    const lease = { stageId: crypto.randomUUID(), projectId, opId, expiresAt };
    await this.#records.stage(lease, []);
    return lease;
  }

  cancelStage(lease: Stage) { return this.#records.cancelStage(lease); }

  releaseSuccessor(pin: string) { return this.#records.release(pin); }

  prepare(options: Omit<ProjectRecordPreparationOptions, "store" | "readStageRefs" | "signal">,
    plan: Parameters<typeof prepareProjectRecordWrite>[1]) {
    return prepareProjectRecordWrite({ ...options, store: this.store, signal: this.signal }, plan);
  }

  async commit(input: Commit, retain?: ProjectLiveScope): Promise<WithReaderPin<ProjectCommitResult>> {
    const { facts, resources } = this.#access;
    this.signal.throwIfAborted();
    if (!facts || !resources || !this.#access.canWrite()) throw new Error("Project write is closed.");
    this.#context = writeContext(facts, resources, input);
    const { successorPin, ...result } = await this.#records.commit(input, this.signal, retain);
    return successorPin ? { ...result, readerPin: successorPin.pinId } : result;
  }

  async recover(input: Commit, retain?: ProjectLiveScope): Promise<WithReaderPin<ProjectRecovery>> {
    const { successorPin, ...result } = await this.#records.recover(input, retain);
    return successorPin ? { ...result, readerPin: successorPin.pinId } : result;
  }

  receipt() { return this.#records.receipt(this.#access.projectId, this.#access.opId); }

}

type ReadMethods = Pick<ProjectLiveStore, "listProjects" | "openProject" | "openReader" | "creationReceipt">;

type AssetProducer<T> = (session: ProjectLivePreparationSession, binding: ProjectAssetWriteBinding) => Promise<Readonly<{
  plan: ProjectRecordCommitPlan; facts: ProjectRecordEditFacts; asset: T;
}>>;

export type StudioProjectOperations = ReadMethods & Readonly<{
  sides: StudioProjectSides;
  readHead(id: string, scope: ProjectLiveScope): Promise<ProjectHead | null>;
  readFacts(id: string, scope: ProjectLiveScope): Promise<ProjectLiveIdbFacts>;
  prepareEdit(head: ProjectHead, operation: StudioProjectEdit, scope: StudioProjectWriteScope,
    retainSuccessor?: ProjectLiveScope): Promise<PreparedProjectLiveWrite>;
  prepareAsset<T>(head: ProjectHead, scope: StudioProjectWriteScope, produce: AssetProducer<T>):
    Promise<PreparedProjectLiveWrite & Readonly<{ asset: T }>>;
  prepareCreate(input: ProjectRecordCreateInput, scope: StudioProjectWriteScope): Promise<PreparedProjectLiveWrite>;
  prepareDraftCopy(input: ProjectStorageDraftCopy, scope: StudioProjectDraftCopyScope): Promise<PreparedProjectLiveWrite>;
  /** Keep a desktop dialog's selected stream open until the prepared operation settles. */
  prepareImport(source: ByteSource | NativeProjectSource, request: NativeProjectImportRequest,
    scope: StudioProjectWriteScope): Promise<PreparedProjectLiveWrite & Readonly<{ document?: SchematicDocument }>>;
  receipt(operation: ProjectLiveOperation, scope: StudioProjectReceiptScope): ReturnType<ProjectLiveStore["receipt"]>;
  readReceiptResult(receipt: ProjectCommitReceipt, scope: StudioProjectReceiptScope): Promise<Uint8Array>;
  readSiteUnitEvidence(owner: string, opId: string, event: DesktopAgentEvent | undefined, scope: ProjectLiveScope): ReturnType<typeof readSiteUnitEvidence>;
  readAgentRequestDigest(query: StudioAgentRequestQuery, scope: ProjectLiveScope): Promise<string | null>;
  readAgentEvidence(query: StudioAgentRequestQuery, requestDigest: string, selector: StudioAgentEvidenceSelector,
    scope: ProjectLiveScope): Promise<Readonly<{ receipt: ProjectCommitReceipt; result: Uint8Array; superseded: boolean }> | null>;
  readSupersededResize(input: Commit, scope: StudioProjectReceiptScope): Promise<{ receipt: ProjectCommitReceipt; result?: Uint8Array } | null>;
  checkWebWorkflowReceipts?(projectId: string, scope: ProjectLiveScope, ...rows: ExecutionReceipt[]): Promise<void>;
  recover(input: Commit, scope: StudioProjectReceiptScope, retainSuccessor?: ProjectLiveScope): ReturnType<ProjectLiveStore["recover"]>;
}>;

type Resources = {
  siteId?: string;
  edit?: ProjectRecordEditFacts; source?: ProjectRecordCreateSource | ProjectRecordImportSource;
  draftCopy?: StudioProjectDraftCopyAuthority; nativeDraftCopy?: ProjectRecordDraftCopyCapture;
};
export type ProjectLiveWriteScope = ProjectLiveScope & Readonly<{
  expiresAt?: number; desktopSource?: () => DesktopCommitSource | undefined; web?: { facts: StudioProjectWriteFacts; resources: Resources };
}>;

type Write = { scope: StudioProjectWriteScope; facts: StudioProjectWriteFacts; intent: ProjectLiveWriteIntent };

function activeGuard({ activeWorkflow }: StudioProjectWriteFacts) {
  return activeWorkflow?.archived === true ? null : activeWorkflow;
}

function checkHead(head: ProjectHead | null, facts: StudioProjectWriteFacts) {
  if (!sameProjectExpected(head && projectHeadToken(head), facts.expected) ||
      (head?.refsDigest ?? null) !== facts.refsDigest || head && head.id !== facts.projectId) {
    invalidStudioProjectOperation("confirmed head changed");
  }
}

function desktopCommitSource(resources: Resources, proof?: SiteUnitWrite, layout?: SiteProposalWrite): DesktopCommitSource | undefined {
  const source = desktopSnapshotSource(resources);
  if (layout) {
    if (source || proof || !("native" in layout)) invalidStudioProjectOperation("invalid layout publication source");
    layout.verifyCurrent();
    return { siteProposal: layout.native };
  }
  return proof ? { ...source, siteUnit: wireSiteUnit(proof) } : source;
}

function desktopSnapshotSource({ source, nativeDraftCopy, siteId }: Resources): DesktopCommitSource | undefined {
  if (nativeDraftCopy) return { draftSource: nativeDraftCopy.proof.source };
  if (!source) return;
  const { capture } = source;
  return { snapshotSource: "kind" in source ? { capture } : {
    capture, sourceRevision: source.sourceRevision, mode: source.mode, flattenedRecipes: source.flattenedRecipes,
    ...(siteId && { site: { id: siteId, manifest: source.manifestRef.hash } }),
  } };
}

function verifyUnitImport(project: OpenedV6Project, proof: SiteUnitWrite) {
  const { reservation } = proof;
  const { manifest } = project;
  if (manifest.workflowMode === "strict_replication") invalidStudioProjectOperation("Import this strict replication Unit in Studio.");
  if (project.manifestRef.hash !== reservation.originalManifestHash || manifest.mode !== reservation.mode ||
      manifest.sourceRevision !== reservation.originRevision || manifest.sourceProjectId !== reservation.originProjectId ||
      manifest.currentRoot.hash !== reservation.originalRoot) invalidStudioProjectOperation("Unit import source pin");
  proof.verifyCurrent();
}

function bindFile(project: OpenedV6Project, prepared: PreparedProjectLiveWrite, scope: ProjectLiveScope): PreparedProjectLiveWrite {
  const stop = scope.signal;
  let submission: ReturnType<PreparedProjectLiveWrite["submit"]> | undefined;
  let cancellation: Promise<void> | undefined;
  const abort = () => { void cancel().catch(() => {}); };
  const release = () => project.release();
  const cancel = () => {
    stop.removeEventListener("abort", abort);
    if (submission) return submission.then(() => {}, () => {});
    return cancellation ??= prepared.cancel().finally(release);
  };
  if (stop.aborted) {
    abort();
  } else {
    stop.addEventListener("abort", abort, { once: true });
  }
  return Object.freeze({
    input: prepared.input, cancel,
    async submit() {
      if (submission || cancellation) invalidStudioProjectOperation("file operation is closed");
      stop.removeEventListener("abort", abort);
      return submission = prepared.submit().finally(release);
    },
  });
}

/** Application entry point. The caller owns the writer lock and authenticated gates through settlement. */
export async function openStudioProjectOperations(lifecycle: StudioProjectLifecycle): Promise<StudioProjectOperations> {
  const bridge = getNativeBridge();
  const web = studioProjectWebAuthority(lifecycle);
  if (!bridge && !lifecycle.web) invalidStudioProjectOperation("Web document authority required");
  function bind(scope: ProjectLiveScope) {
    const bound = studioProjectScope(lifecycle, scope);
    if (bridge && getNativeBridge() !== bridge) {
      invalidStudioProjectOperation("document backend changed");
    }
    bound.verifyCurrent();
    return bound;
  }
  bind(lifecycle);
  let indexed: ProjectLiveIdb | undefined;
  const store = await openProjectLiveStore(web, live => { indexed = live; });
  const webBackend = indexed;
  bind(lifecycle);
  if (!bridge && !indexed) invalidStudioProjectOperation("Web record store did not bind its document");
  const sides = bindStudioProjectSides(bind, bridge ? { bridge } : { indexed: indexed! });
  async function readFacts(id: string, scope: ProjectLiveScope) {
    const bound = bind(scope);
    const facts = indexed ? await indexed.readFacts(id, bound.signal) : await readStudioDesktopFacts(sides, id, bound);
    bound.verifyCurrent();
    return facts;
  }

  function write(scope: StudioProjectWriteScope, intent: ProjectLiveWriteIntent): Write {
    const live = bind(scope);
    if (!bridge && !web.canReadProject(intent.projectId)) invalidStudioProjectOperation("project is outside the authenticated library scope");
    const bound = { ...scope, ...live };
    if (scope.facts.projectId !== intent.projectId) invalidStudioProjectOperation("unauthorized target");
    const facts = { ...scope.facts, ...intent };
    return { scope: bound, facts, intent };
  }

  function stage({ intent, scope, facts }: Write, resources: Resources, plan: ProjectLivePlan, retain?: ProjectLiveScope) {
    return store.prepareWrite(intent, { ...scope,
      ...(indexed ? { web: { facts, resources } } : { desktopSource: () => desktopCommitSource(resources, facts.siteUnit, facts.siteProposal) }),
    }, plan, retain);
  }

  function recovery(operation: StudioProjectReceiptScope["operation"], scope: StudioProjectReceiptScope) {
    const bound = { ...scope, ...bind(scope) };
    if (!matchStudioProjectOperation(operation, bound.operation)) invalidStudioProjectOperation("receipt scope does not authorize this operation");
    return bound;
  }

  return Object.freeze({
    sides, readFacts, listProjects: scope => store.listProjects(bind(scope)),
    openProject: (id, scope) => store.openProject(id, bind(scope)),
    readHead: (id, scope) => store.readHead(id, bind(scope)),
    openReader: (head, scope) => store.openReader(head, bind(scope)),
    creationReceipt: (key, scope) => store.creationReceipt(key, bind(scope)),
    receipt: (operation, scope) => store.receipt(operation, recovery(operation, scope)),
    readReceiptResult: (receipt, scope) => readStudioReceipt(bridge ?? indexed!, receipt, scope),
    readSiteUnitEvidence: (owner, opId, event, scope) => readSiteUnitEvidence(bridge ?? indexed!, owner, opId, event, bind(scope)),
    readAgentRequestDigest: (query, scope) => readStudioAgentRequestDigest(bridge ?? indexed!, query, scope),
    readAgentEvidence: (query, digest, selector, scope) => readStudioAgentEvidence(bridge ?? indexed!, query, digest, selector, scope),
    readSupersededResize: (input, scope) => readStudioSupersededResize(bridge ?? indexed!, input, scope),
    ...(webBackend && { checkWebWorkflowReceipts: (projectId: string, scope: ProjectLiveScope, ...rows: ExecutionReceipt[]) =>
      checkWebWorkflowReceipts(webBackend, projectId, bind(scope), rows) }),
    async recover(input, scope, retain) {
      if (!sameStudioProjectCreation(input.creation, scope.creation)) {
        invalidStudioProjectOperation("recovery creation key does not match the signed operation");
      }
      return store.recover(input, recovery(input, scope), retain && bind(retain));
    },
    async prepareEdit(head, operation, scope, retain) {
      const intent = { projectId: head.id, expected: projectHeadToken(head), opId: scope.facts.opId, origin: scope.facts.origin,
        mutation: studioEditMutation(operation, scope.facts.libraryAction) };
      const entry = write(scope, intent);
      checkHead(head, entry.facts);
      if (retain && entry.facts.libraryAction) invalidStudioProjectOperation("library writes do not retain an editor successor");
      const resources: Resources = {};
      const prepared = await stage(entry, resources, async session => {
        const prepared = await prepareStudioProjectEdit(session, operation, entry.facts, entry.scope.signal);
        resources.edit = prepared.facts;
        return prepared.plan;
      }, retain && bind(retain));
      return prepared;
    },
    async prepareAsset(head, scope, produce) {
      const expected = projectHeadToken(head);
      const entry = write(scope, { projectId: head.id, expected, opId: scope.facts.opId, origin: "user",
        mutation: { kind: "update" } });
      checkHead(head, entry.facts);
      const { opId, edit, sides, result: sideResult, libraryAction } = entry.facts;
      if (edit || sides || sideResult !== undefined || libraryAction) invalidStudioProjectOperation("asset write has unrelated authority");
      const binding = Object.freeze({ opId, expected, refsDigest: head.refsDigest,
        guard: activeGuard(entry.facts), signal: entry.scope.signal });
      let result: Awaited<ReturnType<typeof produce>> | undefined;
      const prepared = await stage(entry, {}, async session => {
        result = await produce(session, binding);
        return result.plan;
      });
      return { ...prepared, asset: result!.asset };
    },
    async prepareCreate(input, scope) {
      const { projectId, opId, origin } = input;
      const entry = write(scope, { projectId, opId, origin, expected: null, mutation: { kind: "create" } });
      entry.scope.verifyCurrent();
      const signal = input.signal ? AbortSignal.any([entry.scope.signal, input.signal]) : entry.scope.signal;
      const capture = await captureProjectRecordCreate({ ...input, signal });
      const resources: Resources = { source: capture.source ?? undefined };
      return stage({ ...entry, scope: { ...entry.scope, signal } }, resources,
        async session => (await prepareProjectRecordCreate(session, capture)).plan);
    },
    async prepareDraftCopy(input, scope) {
      const { projectId, opId, source } = input;
      const verifyDrafts = scope.verifyDrafts.bind(scope);
      const live = write({
        ...scope, verifyCurrent() { scope.verifyCurrent(); verifyDrafts(); },
      }, { projectId, opId, origin: "user", expected: null, mutation: { kind: "create" } });
      const { agent, creation, edit, libraryAction, result, sides } = live.facts;
      if (!source?.pinId || agent || creation || edit || libraryAction || result !== undefined || sides) {
        invalidStudioProjectOperation("Save Copy requires a document-owned source pin and a fresh authorized target");
      }
      const bound = { ...live.scope, facts: live.facts, verifyDrafts };
      const capture = await captureProjectRecordDraftCopy(input, bound);
      const resources = indexed ? { draftCopy: await indexed.draftCopy(capture, bound) } : { nativeDraftCopy: capture };
      return stage(live, resources, session => prepareProjectRecordDraftCopy(session, capture));
    },
    async prepareImport(source, raw, scope) {
      const request = freezeHistoryValue(structuredClone(raw));
      const { projectId, opId, expected, target, updated } = request;
      const entry = write(scope, { projectId, opId, expected, origin: "user", mutation: target });
      if (entry.facts.libraryAction || entry.facts.sides || entry.facts.result !== undefined ||
          entry.facts.agent || entry.facts.edit) invalidStudioProjectOperation("file side binding");
      const siteId = "siteId" in source && typeof source.siteId === "string" ? source.siteId : undefined;
      if (bridge && !siteId && !("captureImport" in source)) invalidStudioProjectOperation("desktop import requires the selected native stream");
      const proof = entry.facts.siteUnit;
      if (proof && (proof.phase !== "import" || proof.action !== "site.focus_unit" ||
          proof.reservation.targetId !== projectId || proof.reservation.importOpId !== opId ||
          proof.reservation.updated !== updated || proof.reservation.siteId !== siteId || expected !== null ||
          target.kind !== "create")) invalidStudioProjectOperation("Unit import authority");
      const { signal } = entry.scope;
      const input = await openProjectFile(source, bridge ? DEFAULT_V6_FILE_LIMITS : WEB_V6_FILE_LIMITS, signal);
      const opened = input.version === 6 ? input : await openConsentedLegacyImport(source, input, request, scope, signal);
      try {
        if (opened.readonlyReason !== null) invalidStudioProjectOperation(opened.readonlyReason);
        if (proof) verifyUnitImport(opened, proof);
        const document = await validateImportedProjectOriginal(opened, entry.scope).catch(error => {
          if (input.version === 5 && !signal.aborted) throw new LegacyProjectConversionError(error);
          throw error;
        });
        entry.scope.verifyCurrent();
        if (bridge && "captureImport" in source) await source.captureImport(request, opened);
        entry.scope.verifyCurrent();
        const resources: Resources = {};
        const prepared = await stage(entry, resources, async session => {
          const imported = await prepareProjectRecordImport(session, opened, { projectId, opId, target, updated,
            guard: activeGuard(entry.facts), signal });
          resources.source = imported.source;
          resources.siteId = siteId;
          return imported.plan;
        });
        return Object.freeze({ ...bindFile(opened, prepared, entry.scope), document });
      } catch (error) {
        await opened.release();
        throw error;
      }
    },
  } satisfies StudioProjectOperations);
}

type WorkflowSelectors = Readonly<{ receiptId?: string; viewId?: string; projectReceiptScope?: StudioProjectReceiptScope }>;

export type StudioProjectSides = Readonly<{
  get<S extends ProjectLiveSideStore>(store: S, id: string, scope: ProjectLiveScope,
    lookup?: Readonly<{ projectId?: string }>): Promise<ProjectLiveSideRows[S] | undefined>;
  readWorkflowReadStamp(id: string, scope: ProjectLiveScope): ReturnType<ProjectLiveSides["readWorkflowReadStamp"]>;
  agentReceipt(id: string, receiptId: string, scope: ProjectLiveScope): ReturnType<ProjectLiveSides["agentReceipt"]>;
  agentProjectState(id: string, receiptId: string, scope: ProjectLiveScope): ReturnType<ProjectLiveSides["agentProjectState"]>;
  workflowProjectState(id: string, scope: ProjectLiveScope, selectors?: WorkflowSelectors): Promise<ProjectLiveWorkflowState>;
  saveWorkflowView(request: Parameters<ProjectLiveSides["saveWorkflowView"]>[0],
    scope: ProjectLiveScope): ReturnType<ProjectLiveSides["saveWorkflowView"]>;
}>;

export function bindStudioProjectSides(bind: (scope: ProjectLiveScope) => ProjectLiveScope,
  backend: { bridge: NativeBridge } | { indexed: ProjectLiveIdb }): StudioProjectSides {
  const sides = "bridge" in backend ? createProjectLiveSidesDesktop(backend.bridge, (id, scope) => getDesktopLiveProjectRuntime()!.openProject(id, scope)) : createProjectLiveSidesIdb(backend.indexed);

  async function run<T>(scope: ProjectLiveScope, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const bound = bind(scope);
    const result = await action(bound.signal);
    bound.verifyCurrent();
    return result;
  }

  async function workflowProjectState(id: string, scope: ProjectLiveScope,
    { receiptId, viewId, projectReceiptScope }: WorkflowSelectors = {}) {
    if (!projectReceiptScope) return run(scope, signal => sides.workflowProjectState(id, receiptId, viewId, undefined, { signal }));
    const { projectId, opId, origin } = projectReceiptScope.operation;
    if (projectId !== id) invalidStudioProjectOperation("grouped receipt scope does not authorize the requested project");
    const combined = studioProjectScope(bind(scope), bind(projectReceiptScope));
    const scopedSides = "bridge" in backend ? sides : createProjectLiveSidesIdb(backend.indexed, origin);
    return run(combined, signal => scopedSides.workflowProjectState(id, receiptId, viewId, opId, { signal }));
  }

  return Object.freeze({
    get: (store, id, scope, lookup) => run(scope, signal => sides.get(store, id, { ...lookup, signal })),
    readWorkflowReadStamp: (id, scope) => run(scope, signal => sides.readWorkflowReadStamp(id, { signal })),
    agentReceipt: (id, receiptId, scope) => run(scope, signal => sides.agentReceipt(id, receiptId, { signal })),
    agentProjectState: (id, receiptId, scope) => run(scope, signal => sides.agentProjectState(id, receiptId, { signal })),
    workflowProjectState, saveWorkflowView: (request, scope) => run(scope, signal => sides.saveWorkflowView(request, { signal })),
  } satisfies StudioProjectSides);
}

export async function readStudioDesktopFacts(sides: StudioProjectSides, id: string, scope: ProjectLiveScope): Promise<ProjectLiveIdbFacts> {
  const { project, run } = await sides.workflowProjectState(id, scope);
  return { head: project ?? null, activeWorkflow: run ? { runId: run.run.runId, runVersion: run.run.runVersion,
    ...(run.archived === true && { archived: true }) } : null };
}

type LedgerEntry = { receipt: ProjectCommitReceipt; manualResize?: boolean; resultActor?: StudioProjectReceiptScope["agent"] };

function savedOperation(live: ProjectLiveIdb, projectId: string, opId: string) {
  return readRow<LedgerEntry>(live.db, s.receipts, JSON.stringify([projectId, opId]));
}

async function readResult(live: ProjectLiveIdb, receipt: ProjectCommitReceipt) {
  if (!receipt.result) invalidStudioProjectOperation("missing result record");
  return checkedRecord(await readRow<StoredRecord>(live.db, s.records, receipt.result.hash), receipt.result);
}

type UnitEvidenceRow = { receipt: ProjectCommitReceipt; result: Uint8Array; rowDigest?: string };
type UnitEvidence = { pointer: UnitIndex; intent: UnitEvidenceRow; done?: UnitEvidenceRow };
type NativeUnitEvidence = { pointer: UnitIndex; intent: { receipt: ProjectCommitReceipt; result: unknown };
  done?: { receipt: ProjectCommitReceipt; result: unknown } };

async function readSiteUnitEvidence(backend: NativeBridge | ProjectLiveIdb, owner: string, opId: string,
  event: DesktopAgentEvent | undefined, scope: ProjectLiveScope) {
  checkProjectLiveScope(scope);
  const evidence = "invoke" in backend
    ? event && await readNativeUnitEvidence(backend, owner, opId, event.id)
    : await readWebUnitEvidence(backend, owner, opId);
  checkProjectLiveScope(scope);
  if (!evidence) return;
  const intent = unitEnvelope(evidence, owner, opId, "intent");
  if (evidence.done) {
    const done = unitEnvelope(evidence, owner, opId, "done");
    if (done.receipt.action !== intent.receipt.action || done.receipt.siteId !== intent.receipt.siteId ||
        done.receipt.unitId !== intent.receipt.unitId || done.receipt.resultRef !== intent.receipt.resultRef ||
        done.receipt.before !== intent.receipt.before || done.receipt.siteRev < intent.receipt.siteRev ||
        done.receipt.siteRev - intent.receipt.siteRev > Number(done.receipt.action === "site.focus_unit")) unitEvidenceError();
    return done;
  }
  return intent;
}

function unitQuery(pointer: UnitIndex, owner: string, opId: string) {
  const query = { windowSessionId: owner, initiatingProjectId: pointer.sourceProjectId, logicalOpId: opId };
  return { ...query, operationId: agentOperationRequestKey(query) };
}

function unitEnvelope({ pointer, intent, done }: UnitEvidence, owner: string, opId: string, phase: "intent" | "done") {
  const query = unitQuery(pointer, owner, opId);
  const { id, opId: storageOpId } = agentEvidenceAddress(query, query.operationId + (phase === "done" ? ":done" : ""));
  const row = (phase === "intent" ? intent : done)!;
  const value = parseCanonicalJson(row.result) as { id: string; rowDigest: string; kind: string; operation: { digest: string; receipt: EditReceipt } };
  const receipt = checkedUnitReceipt(value.operation.receipt, phase === "intent" ? "unknown" : "committed");
  if (value.kind !== "agent-operation" || value.id !== id || !isHash(value.rowDigest) ||
      row.rowDigest !== undefined && row.rowDigest !== value.rowDigest ||
      row.receipt.opId !== storageOpId || row.receipt.projectId !== pointer.sourceProjectId ||
      row.receipt.before?.generation !== receipt.before || row.receipt.after?.generation !== receipt.after ||
      receipt.projectId !== pointer.sourceProjectId || receipt.opId !== opId ||
      value.operation.digest !== pointer.digest || phase === "intent" && pointer.storageOpId !== storageOpId) unitEvidenceError();
  return { digest: pointer.digest, receipt };
}

async function readNativeUnitEvidence(bridge: NativeBridge, owner: string, opId: string, eventId: string): Promise<UnitEvidence | null> {
  const reply = await desktopRecords<NativeUnitEvidence | null>(bridge, { op: "siteUnitEvidence", owner, opId, eventId });
  const unpack = (row: NativeUnitEvidence["intent"]) => ({ receipt: row.receipt, result: readNativeResultBytes(row.result, row.receipt) });
  return reply && { pointer: reply.pointer, intent: unpack(reply.intent), ...(reply.done && { done: unpack(reply.done) }) };
}

async function readWebUnitEvidence(backend: ProjectLiveIdb, owner: string, opId: string): Promise<UnitEvidence | undefined> {
  const pointer = await readIndex<UnitIndex>(backend.db, siteUnitKey(owner, opId));
  if (!pointer) return;
  const query = unitQuery(pointer, owner, opId);
  async function read(key: string) {
    const { opId: storageOpId, id } = agentEvidenceAddress(query, key);
    const [entry, row] = await Promise.all([savedOperation(backend, query.initiatingProjectId, storageOpId),
      readRow<{ value: StoredAgentReceipt }>(backend.db, s.sides, ["agentReceipts", id])]);
    if (!entry) return;
    const { receipt, resultActor } = entry;
    if (resultActor?.windowSessionId !== owner || resultActor.operationId !== key ||
        resultActor.requestDigest !== pointer!.digest || resultActor.initiatingProjectId !== query.initiatingProjectId) unitEvidenceError();
    return { receipt, result: await readResult(backend, receipt), rowDigest: row && workflowReceiptRowDigest(row.value) };
  }
  const [intent, done] = await Promise.all([read(query.operationId), read(query.operationId + ":done")]);
  return { pointer, intent: intent ?? unitEvidenceError(), done };
}

export async function readStudioReceipt(backend: NativeBridge | ProjectLiveIdb, receipt: ProjectCommitReceipt, scope: StudioProjectReceiptScope) {
  if (!("invoke" in backend)) {
    const { projectId, opId } = scope.operation;
    const saved = await savedOperation(backend, projectId, opId);
    if (!saved || saved.receipt.digest !== receipt.digest ||
        saved.resultActor?.windowSessionId !== scope.agent?.windowSessionId ||
        saved.resultActor?.requestDigest !== scope.agent?.requestDigest ||
        saved.resultActor?.operationId !== scope.agent?.operationId) throw new AgentEvidenceProjectUnreadable();
    return readResult(backend, saved.receipt);
  }
  const reply = await desktopRecords(backend, {
    op: "receiptResult", receipt: new TextDecoder().decode(encodeProjectCommitReceipt(receipt)),
  });
  return readNativeResultBytes(reply, receipt);
}

async function checkWebWorkflowReceipts(backend: ProjectLiveIdb, projectId: string, scope: ProjectLiveScope,
  rows: readonly ExecutionReceipt[]) {
  for (const row of rows) {
    const key = "workflow-execution:" + sha256Hex(encoder.encode(row.id));
    const saved = await savedOperation(backend, projectId, key);
    if (!saved?.receipt.result) invalidStudioProjectOperation("missing workflow continuation");
    const value = parseCanonicalJson(await readResult(backend, saved.receipt)) as { id: string; digest: string; rowDigest: string };
    if (value.id !== row.id || value.digest !== row.digest || value.rowDigest !== workflowReceiptRowDigest(row)) {
      invalidStudioProjectOperation("workflow continuation changed");
    }
  }
  checkProjectLiveScope(scope);
}

function readNativeResultBytes(reply: unknown, receipt: ProjectCommitReceipt) {
  if (!receipt.result) invalidStudioProjectOperation("missing native receipt result reference");
  if (!Array.isArray(reply) || reply.length !== receipt.result!.rawBytes || reply.length > MAX_PROJECT_RESULT_BYTES ||
      reply.some(value => !Number.isInteger(value) || value < 0 || value > 255)) invalidStudioProjectOperation("native receipt result reply");
  const bytes = Uint8Array.from(reply);
  if (!sameRecordRef(recordRef(10, bytes), receipt.result)) invalidStudioProjectOperation("native receipt result bytes");
  return bytes;
}

export async function readStudioAgentRequestDigest(backend: NativeBridge | ProjectLiveIdb, query: StudioAgentRequestQuery,
  scope: ProjectLiveScope): Promise<string | null> {
  if ("invoke" in backend) return desktopRecords(backend, { op: "agentRequestDigest", query });
  const indexed = await readIndex<AgentResultLookup>(backend.db, agentResultKey(query));
  if (indexed?.scope.operation.origin === "workflow") {
    const { projectId } = indexed.scope.operation;
    const { head, activeWorkflow } = await backend.readFacts(projectId, scope.signal);
    if (!head || !sameProjectExpected(head, indexed.receipt.after) || !sameProjectGuard(activeWorkflow, indexed.receipt.replayGuard)) {
      throw new Error("Project Agent evidence authorization denied.");
    }
  }
  return indexed?.scope.agent?.requestDigest ?? null;
}

export async function readStudioAgentEvidence(backend: NativeBridge | ProjectLiveIdb, query: StudioAgentRequestQuery,
  requestDigest: string, selector: StudioAgentEvidenceSelector, scope: ProjectLiveScope) {
  if ("invoke" in backend) {
    const reply = await desktopRecords<{ receipt: ProjectCommitReceipt; result: number[]; superseded: boolean } | null>(backend, {
      op: "readAgentEvidence", query, requestDigest, selector,
    });
    return reply && { ...reply, result: readNativeResultBytes(reply.result, reply.receipt) };
  }
  const { initiatingProjectId } = query;
  const indexed = selector.kind === "side" ? undefined : await readIndex<AgentResultLookup>(backend.db, agentResultKey(query));
  const op = selector.kind === "side" ? { projectId: initiatingProjectId, ...agentEvidenceAddress(query, selector.sideOperationId) } :
    indexed?.scope.operation;
  if (!op) return null;
  const saved = await savedOperation(backend, op.projectId, op.opId);
  if (!saved || saved.resultActor?.requestDigest !== requestDigest) return null;
  const { receipt } = saved;
  const { head, activeWorkflow } = await backend.readFacts(op.projectId, scope.signal);
  if (selector.kind === "side" && (!head || head.summary.archived || !sameProjectGuard(receipt.replayGuard, activeWorkflow))) {
    if (receipt.replayGuard) throw new Error("Project Agent evidence authorization denied.");
    throw editError("result_unknown", "Project Agent evidence authorization denied.");
  }
  const superseded = !!receipt.after && head?.generation !== receipt.after.generation;
  if (selector.kind === "delete" && receipt.after !== null) return null;
  if (selector.kind === "resize" && (!saved.manualResize || !superseded)) return null;
  return { receipt, result: await readResult(backend, receipt), superseded };
}

async function readStudioSupersededResize(backend: NativeBridge | ProjectLiveIdb, input: Commit, scope: StudioProjectReceiptScope) {
  const control = encodeProjectCommit(input);
  if ("invoke" in backend) {
    const reply = await desktopRecords<{ receipt: ProjectCommitReceipt; result?: unknown } | null>(backend, {
      op: "supersededResize", control: new TextDecoder().decode(control),
    });
    scope.verifyCurrent();
    if (reply === null) return null;
    const receipt = decodeProjectCommitReceipt(encodeProjectCommitReceipt(reply.receipt));
    if (!matchesProjectReceipt(receipt, input, input.guard)) invalidStudioProjectOperation("superseded resize receipt binding");
    if (!receipt.result && reply.result !== undefined) invalidStudioProjectOperation("unexpected superseded resize result");
    return { receipt, ...(receipt.result && { result: readNativeResultBytes(reply.result, receipt) }) };
  }
  const saved = await savedOperation(backend, input.projectId, input.opId);
  if (!saved?.manualResize || saved.receipt.digest !== input.digest) return null;
  const { receipt } = saved;
  const head = await readRow<StoredHead>(backend.db, s.heads, input.projectId);
  if (!head || "kind" in head || head.generation <= (receipt.after?.generation ?? 0)) return null;
  return { receipt, result: receipt.result ? await readResult(backend, receipt) : undefined };
}

type ReadOnlyProject = Readonly<{ projectId: string; reason: LegacyReadOnlyReason }>;

export type ProjectLiveOpen =
  | Readonly<{ status: "ready"; head: ProjectHead }>
  | Readonly<{ status: "missing" }>
  | (ReadOnlyProject & Readonly<{
    status: "readOnly";
    readSource(): Promise<Awaited<ReturnType<ProjectMigrationSession["readSource"]>> | null>;
  }>);

export type ProjectLiveList = Readonly<{ projects: readonly DesktopProjectListing[]; readOnly: readonly ReadOnlyProject[]; }>;

export interface ProjectLiveStore {
  listProjects(scope: ProjectLiveScope): Promise<ProjectLiveList>;
  openProject(projectId: string, scope: ProjectLiveScope): Promise<ProjectLiveOpen>;
  readHead(projectId: string, scope: ProjectLiveScope): Promise<ProjectHead | null>;
  openReader(head: ProjectHead, scope: ProjectLiveScope): Promise<ProjectLiveReader>;
  creationReceipt(key: ProjectCreationKey, scope: ProjectLiveScope): ReturnType<ProjectRecordStoreExtension["creationReceipt"]>;
  receipt(operation: ProjectLiveOperation, scope: ProjectLiveRecoveryScope): ReturnType<ProjectRecordStore["receipt"]>;
  recover(input: Commit, scope: ProjectLiveRecoveryScope, retain?: ProjectLiveScope):
    Promise<WithSuccessor<Awaited<ReturnType<ProjectRecordStoreExtension["recover"]>>>>;
  prepareWrite(intent: ProjectLiveWriteIntent, scope: ProjectLiveWriteScope, plan: ProjectLivePlan,
    retain?: ProjectLiveScope): Promise<PreparedProjectLiveWrite>;
}

type ReaderStore = Parameters<typeof openProjectRecordReader>[0];

type DesktopLive = NonNullable<ReturnType<typeof getDesktopLiveProjectRuntime>>;

type BindPin = Parameters<typeof bindProjectSuccessor>[4];

function bindPrepared(write: PreparedProjectPinWrite, retain: ProjectLiveScope | undefined,
  release: (pin: string) => Promise<void>, bind: BindPin): PreparedProjectLiveWrite {
  return Object.freeze({ input: write.input, cancel: write.cancel, uncommitted: write.uncommitted, async submit() {
    return bindProjectSuccessor(write.input, await write.submit(), retain, release, bind);
  } });
}

function scoped(scope: ProjectLiveScope, checkBackend: () => void, signal = scope.signal): ProjectLiveScope {
  return Object.freeze({ signal, verifyCurrent() { checkBackend(); scope.verifyCurrent(); } });
}

async function current<T>(scope: ProjectLiveScope, action: () => Promise<T>): Promise<T> {
  const result = await action();
  scope.signal.throwIfAborted();
  return result;
}

async function openReader(store: ReaderStore, head: ProjectHead, scope: ProjectLiveScope,
  lookups: (pin: string) => ProjectLivePinLookups) {
  const reader = await openProjectRecordReader(store, head, scope.signal);
  try {
    scope.signal.throwIfAborted();
    return bindProjectLiveReader(reader, lookups(reader.pinId), scope);
  } catch (error) {
    await reader.release().catch(() => {});
    throw error;
  }
}

async function openWebProject(live: ProjectLiveIdb, projectId: string, scope: ProjectLiveScope): Promise<ProjectLiveOpen> {
  try {
    const head = await current(scope, () => live.readHead(projectId, scope.signal));
    return head ? { status: "ready", head } : { status: "missing" };
  } catch (error) {
    if (!(error instanceof ProjectLiveIdbReadOnly)) throw error;
    scope.signal.throwIfAborted();
    return Object.freeze({ status: "readOnly", projectId, reason: error.reason,
      readSource: () => current(scope, () => live.readLegacySource(projectId, scope.signal)) });
  }
}

function webStore(live: ProjectLiveIdb): ProjectLiveStore {
  const capture = (scope: ProjectLiveScope) => scoped(scope, () => live.signal.throwIfAborted(),
    AbortSignal.any([scope.signal, live.signal]));
  const lookups = (pin: string) => live.lookups(pin);
  const bindPin: BindPin = async (head, pin, scope) => {
    scope.signal.throwIfAborted();
    const successorLookups = live.lookups(pin);
    return bindProjectLiveReader(bindPinnedProjectRecordReader(live.reads, head, pin), successorLookups, scope);
  };
  return Object.freeze({
    async listProjects(scope) {
      const bound = capture(scope);
      const { heads, readOnly } = await current(bound, () => live.listHeads(bound.signal));
      return {
        projects: heads.map(({ summary, id, generation, blockRevision }) =>
          ({ authority: "v3" as const, summary: { ...summary, id, generation, blockRevision } })),
        readOnly: readOnly.map(({ projectId, reason }) => ({ projectId, reason })),
      };
    },
    openProject: (id, scope) => openWebProject(live, id, capture(scope)),
    readHead(id, scope) {
      const bound = capture(scope);
      return current(bound, () => live.readHead(id, bound.signal));
    },
    openReader(head, scope) {
      const bound = capture(scope);
      return openReader({ ...live.reads, readHead: id => live.readHead(id, bound.signal) }, head, bound, lookups);
    },
    creationReceipt: (key, scope) => current(capture(scope), () => live.reads.creationReceipt(key)),
    async receipt(operation, scope) {
      const recovery = await openProjectLiveWebRecovery(live, operation, scope);
      return current(capture(scope), () => recovery.receipt());
    },
    async recover(input, scope, retain) {
      const recovery = await openProjectLiveWebRecovery(live, input, scope);
      const owner = retain && capture(retain);
      const result = await recovery.recover(input, owner);
      if (!result.readerPin) checkProjectLiveScope(capture(scope));
      return bindProjectSuccessor(input, result, owner, live.reads.release, async (head, pin, lifetime) => {
        scope.signal.throwIfAborted();
        return bindPin(head, pin, lifetime);
      });
    },
    async prepareWrite(intent, scope, plan, retain) {
      const owner = retain && capture(retain);
      return bindPrepared(await prepareProjectLiveWebWrite(live, intent, scope, plan, owner), owner, live.reads.release, bindPin);
    },
  } satisfies ProjectLiveStore);
}

function desktopStore(live: DesktopLive, bridge: NonNullable<ReturnType<typeof getNativeBridge>>): ProjectLiveStore {
  const capture = (scope: ProjectLiveScope) => scoped(scope, () => {
    if (!live.isCurrent()) throw new Error("Desktop project record session closed.");
  });
  const lookups = (pin: string) => projectLiveDesktopLookups(bridge, pin);
  const bindPin: BindPin = async (head, pin, scope) => {
    scope.signal.throwIfAborted();
    await live.checkSuccessorPin(head, pin, scope);
    scope.signal.throwIfAborted();
    return bindProjectLiveReader(bindPinnedProjectRecordReader(live.records, head, pin), lookups(pin), scope);
  };
  return Object.freeze({
    async listProjects(scope) {
      const bound = capture(scope);
      return { projects: await current(bound, () => live.listProjects(bound.signal)), readOnly: [] };
    },
    async openProject(id, scope) {
      const bound = capture(scope);
      const result = await live.openProject(id, bound);
      if (result.status !== "readOnly") return result;
      return { status: "readOnly", projectId: id, reason: result.reason, readSource: result.readSource };
    },
    readHead: (id, scope) => current(capture(scope), () => live.readHead(id, scope.signal)),
    openReader(head, scope) {
      const bound = capture(scope);
      return openReader({ ...live.records, readHead: id => live.readHead(id, bound.signal) }, head, bound, lookups);
    },
    creationReceipt: (key, scope) => live.creationReceipt(key, capture(scope)),
    receipt: ({ projectId, opId }, scope) => live.receipt(projectId, opId, capture(scope)),
    async recover(input, scope, retain) {
      const owner = retain && capture(retain);
      const result = await live.recover(input, capture(scope), owner);
      return bindProjectSuccessor(input, result, owner, live.records.release, bindPin);
    },
    async prepareWrite(intent, scope, plan, retain) {
      const target = freezeHistoryValue(structuredClone(intent));
      const bound = capture(scope);
      const owner = retain && capture(retain);
      const prepared = await live.prepareWrite(target, { ...bound, expiresAt: scope.expiresAt ?? Date.now() + 120_000 },
        session => planWithProjectLivePin(session, session.priorPinId, lookups, live.records.getWorkflowRecord, bound, plan),
        owner, scope.desktopSource);
      return bindPrepared(prepared, owner, live.records.release, bindPin);
    },
  } satisfies ProjectLiveStore);
}

/** Bind one document to its native record session or the production IndexedDB connection. */
export async function openProjectLiveStore(webAuthority: ProjectLiveIdbAuthority,
  bindWeb?: (live: ProjectLiveIdb) => void): Promise<ProjectLiveStore> {
  const bridge = getNativeBridge();
  if (bridge) {
    const desktop = getDesktopLiveProjectRuntime();
    if (!desktop || !desktop.isCurrent()) throw new Error("Desktop project record session is unavailable.");
    return desktopStore(desktop, bridge);
  }
  const live = await openProjectLiveIdb(webAuthority);
  bindWeb?.(live);
  return webStore(live);
}

function openProjectLiveWebRecovery(live: ProjectLiveIdb, operation: ProjectLiveOperation, scope: ProjectLiveRecoveryScope) {
  return live.openOperation({ ...operation, signal: scope.signal, canWrite: () => false, creation: scope.creation });
}

export async function prepareProjectLiveWebWrite(live: ProjectLiveIdb, intent: ProjectLiveWriteIntent,
  scope: ProjectLiveWriteScope, plan: ProjectLivePlan, retain?: ProjectLiveScope): Promise<PreparedProjectPinWrite> {
  const { operation, expected, lease } = await live.beginWrite(intent.projectId, intent.expected, scope);
  const { signal, store } = operation;
  return prepareLiveWrite({
    store, lease, expected, signal, verify: () => signal.throwIfAborted(),
    submission: { commit: input => operation.commit(input, retain), recover: input => operation.recover(input, retain),
      release: pin => live.reads.release(pin) },
    cancelStage: stage => operation.cancelStage(stage),
    confirmUncommitted: input => operation.recover(input).then(result => result.status === "uncommitted"),
    keepCommittedStage: false, retain,
  }, (session, pin) => planWithProjectLivePin(session, pin, pin => live.lookups(pin),
    (hash, pin) => store.getWorkflowRecord(hash, pin), scope, plan));
}

type LivePreparationStore = ProjectRecordPreparationOptions["store"] & {
  readHead(id: string, signal?: AbortSignal): Promise<ProjectHead | null>;
  getRecords(refs: readonly RecordRef[], pin: string, signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  stage(lease: Stage, frames: readonly Uint8Array[], signal?: AbortSignal): Promise<void>;
};

type LivePreparation = Omit<ProjectRecordPreparationOptions, "store" | "encodeBatch" | "verifyAfter" | "verifyBefore"> & {
  store: LivePreparationStore;
  verify(): void;
  submission: Parameters<typeof submitWithProjectSuccessor>[0];
  cancelStage(stage: Stage): Promise<void>;
  confirmUncommitted?(input: Commit): Promise<boolean>;
  keepCommittedStage: boolean;
  retain?: ProjectLiveScope;
};

async function prepareLiveWrite(options: LivePreparation,
  plan: (session: ProjectRecordPreparationSession, pin: string | null) => Promise<ProjectRecordCommitPlan>): Promise<PreparedProjectPinWrite> {
  const { store, signal, verify, submission, cancelStage, confirmUncommitted, retain } = options;
  let lease = options.lease;
  let pin: string | null = null;
  let closed = false;
  let cancellation: Promise<void> | undefined;
  const close = () => {
    closed = true;
    signal?.removeEventListener("abort", abort);
  };
  const cancel = () => {
    if (!closed) {
      close();
      cancellation = cancelStage(lease);
    }
    return cancellation ?? Promise.resolve();
  };
  const abort = () => { void cancel().catch(() => {}); };
  try {
    verify();
    const input = await preparePersistenceRecordWrite({
      lease, expected: options.expected, signal, readStageRefs: options.readStageRefs,
      verifyBefore: verify, verifyAfter: verify,
      store: {
        readHead: id => { verify(); return store.readHead(id, signal); },
        getRecords: (refs, pin) => { verify(); return store.getRecords(refs, pin, signal); },
        stage: (stage, frames) => { verify(); return store.stage(stage, frames, signal); },
        seal: (stage, delta) => { verify(); return store.seal(stage, delta); },
        async pin(expected, id) { verify(); return pin = await store.pin(expected, id); },
        renewPin: store.renewPin && (pin => { verify(); return store.renewPin!(pin); }),
        release: pin => store.release(pin),
        renewStage: store.renewStage && (async (stage, expiry) => {
          verify();
          return lease = await store.renewStage!(stage, expiry);
        }),
      },
    }, session => plan(session, pin));
    verify();
    signal?.addEventListener("abort", abort, { once: true });
    return Object.freeze({
      input, cancel, uncommitted: confirmUncommitted && (() => confirmUncommitted(input)),
      async submit() {
        if (closed) throw new Error("Project write is closed.");
        close();
        let confirmed = false;
        try {
          const result = await submitWithProjectSuccessor(submission, input, verify, retain,
            confirmUncommitted && input.origin === "workflow" ? control => control : undefined);
          confirmed = result.status === "committed" || result.status === "replayed";
          return result;
        } finally {
          if (!confirmed || !options.keepCommittedStage) await cancelStage(lease).catch(() => {});
        }
      },
    });
  } catch (error) {
    await cancel().catch(() => {});
    throw error;
  }
}

type DesktopRecordStore = NonNullable<ReturnType<typeof getDesktopProjectRecordStore>>;

export type DesktopProjectLifecycle = Readonly<{
  signal?: AbortSignal;
  /** Throw when the caller's session, writer, selection or other captured authority changes. */
  verifyCurrent(): void;
}>;

type ReadOnlyMigration = Extract<ProjectMigrationResult, { status: "readOnly" }>;

export type OpenDesktopProject = Readonly<{ status: "ready"; head: ProjectHead }> | Readonly<{ status: "missing" }> |
  (ReadOnlyMigration & Pick<ProjectMigrationSession, "readSource">);

type DesktopRecordReader = Pick<ProjectRecordStore, "pin" | "release"> &
  Pick<ProjectRecordStoreExtension, "renewPin"> & Pick<DesktopRecordStore, "getRecords" | "getWorkflowRecord">;

function yieldMigration() {
  // Each advance has already committed its checkpoint. Give input and cancellation a turn before the next batch.
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

function opened(head: ProjectHead | null): OpenDesktopProject {
  return head === null ? { status: "missing" } : { status: "ready", head };
}

class DesktopLiveProjectRuntime {
  readonly #store: DesktopRecordStore;
  readonly #opens = new Map<string, Promise<OpenDesktopProject>>();
  readonly records: DesktopRecordReader;

  constructor(store: DesktopRecordStore) {
    this.#store = store;
    this.records = Object.freeze({
      pin: store.pin.bind(store),
      release: store.release.bind(store),
      renewPin: store.renewPin.bind(store),
      getRecords: store.getRecords.bind(store),
      getWorkflowRecord: store.getWorkflowRecord.bind(store),
    });
  }

  isCurrent() {
    return this.#store.isCurrent();
  }

  #verify(scope: DesktopProjectLifecycle) {
    scope.signal?.throwIfAborted();
    if (!this.isCurrent()) throw new Error("Desktop project record session closed");
    scope.verifyCurrent();
  }

  listProjects(signal?: AbortSignal) {
    return this.#store.listHeads(signal);
  }

  /** Confirmed metadata read for ordinary edits, recovery and refresh. */
  readHead(projectId: string, signal?: AbortSignal) {
    return this.#store.readHead(projectId, signal);
  }

  /** Explicit open may advance a listed v2 project's durable migration checkpoints. */
  async openProject(projectId: string, scope: DesktopProjectLifecycle): Promise<OpenDesktopProject> {
    this.#verify(scope);
    const previous = this.#opens.get(projectId);
    const task = this.#open(projectId, scope, previous);
    this.#opens.set(projectId, task);
    try { return await task; }
    finally { if (this.#opens.get(projectId) === task) this.#opens.delete(projectId); }
  }

  async #open(projectId: string, scope: DesktopProjectLifecycle, previous?: Promise<OpenDesktopProject>): Promise<OpenDesktopProject> {
    if (previous) await previous.catch(() => {});
    const { signal } = scope;
    for (;;) {
      this.#verify(scope);
      const head = await this.readHead(projectId, signal);
      this.#verify(scope);
      if (head !== null) return opened(head);
      const authority = await this.#store.listedAuthority(projectId, signal);
      this.#verify(scope);
      if (authority === null) return opened(null);
      if (authority === "v3") {
        const current = await this.readHead(projectId, signal);
        this.#verify(scope);
        return opened(current);
      }
      try { return await this.#migrate(projectId, scope); }
      catch (error) {
        if (!(error instanceof StaleLegacyProjectSource)) throw error;
        // A source change invalidates its migration binding. Re-read authority before taking a new binding.
        this.#verify(scope);
        await yieldMigration();
      }
    }
  }

  async #migrate(projectId: string, scope: DesktopProjectLifecycle): Promise<OpenDesktopProject> {
    const { signal } = scope;
    const migration = await openProjectMigrationBridge(projectId, { signal });
    for (;;) {
      this.#verify(scope);
      const result = await migration.advance();
      this.#verify(scope);
      if (result.status === "switched") {
        const confirmed = await this.readHead(projectId, signal);
        this.#verify(scope);
        return opened(confirmed);
      }
      if (result.status === "readOnly") {
        return { ...result, readSource: async () => {
          this.#verify(scope);
          const source = await migration.readSource();
          this.#verify(scope);
          return source;
        } };
      }
      await yieldMigration();
    }
  }

  async creationReceipt(key: ProjectCreationKey, scope: DesktopProjectLifecycle) {
    this.#verify(scope);
    const receipt = await this.#store.creationReceipt(key, scope.signal);
    this.#verify(scope);
    return receipt;
  }

  async receipt(projectId: string, opId: string, scope: DesktopProjectLifecycle) {
    this.#verify(scope);
    const receipt = await this.#store.receipt(projectId, opId, scope.signal);
    this.#verify(scope);
    return receipt;
  }

  prepareWrite(intent: ProjectLiveWriteIntent, scope: DesktopProjectWriteOptions,
    plan: (session: DesktopProjectPreparationSession) => Promise<ProjectRecordCommitPlan>, retain?: ProjectLiveScope, source?: () => DesktopCommitSource | undefined) {
    return prepareDesktopProjectWrite(this.#store, intent, scope, () => this.#verify(scope), plan, retain, source);
  }

  async recover(input: Commit, scope: DesktopProjectLifecycle, retain?: ProjectLiveScope) {
    this.#verify(scope);
    const result = await this.#store.recover(input, retain ? true : undefined);
    try {
      this.#verify(scope);
      return result;
    } catch (error) {
      if (result.readerPin) await this.#store.release(result.readerPin).catch(() => {});
      throw error;
    }
  }

  checkSuccessorPin(head: ProjectHead, pin: string, scope: DesktopProjectLifecycle) {
    this.#verify(scope);
    return this.#store.checkSuccessorPin(head, pin, scope.signal);
  }
}

let desktopRuntime: DesktopLiveProjectRuntime | undefined;

/** Bind the live project routes to the current desktop document's native bridge. */
export function getDesktopLiveProjectRuntime(): DesktopLiveProjectRuntime | undefined {
  if (desktopRuntime?.isCurrent()) return desktopRuntime;
  const store = getDesktopProjectRecordStore();
  desktopRuntime = store && new DesktopLiveProjectRuntime(store);
  return desktopRuntime;
}

export type DesktopProjectWriteOptions = DesktopProjectLifecycle & Readonly<{ expiresAt: number }>;

export type DesktopProjectPreparationSession = ProjectRecordPreparationSession & Readonly<{
  /** The native pin for the captured head, valid only while the plan runs. */
  priorPinId: string | null;
}>;

/** The caller holds the project writer lock through preparation, submission and receipt publication. */
async function prepareDesktopProjectWrite(store: DesktopRecordStore, intent: ProjectLiveWriteIntent,
  { expiresAt, signal }: DesktopProjectWriteOptions, verify: () => void,
  plan: (session: DesktopProjectPreparationSession) => Promise<ProjectRecordCommitPlan>,
  retain?: ProjectLiveScope, source?: () => DesktopCommitSource | undefined) {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new RangeError("Desktop project stage expiry must be in the future");
  verify();
  const lease = await store.beginStage(intent.projectId, intent.opId, expiresAt);
  const retainSuccessor = retain ? true : undefined;
  let captured: DesktopCommitSource | undefined;
  return prepareLiveWrite({
    store, lease, expected: intent.expected, signal, verify, readStageRefs: store.readStageRefs,
    submission: {
      commit: input => store.commit(input, retainSuccessor, captured),
      recover: input => store.recover(input, retainSuccessor),
      release: pin => store.release(pin),
    },
    cancelStage: stage => store.cancelStage(stage), keepCommittedStage: true, retain,
  }, async (session, priorPinId) => {
    const result = await plan(Object.freeze({ ...session, priorPinId }));
    if (result.origin !== intent.origin || result.mutation.kind !== intent.mutation.kind) {
      throw new Error("Prepared project commit changed its operation or origin");
    }
    captured = source?.();
    return result;
  });
}
