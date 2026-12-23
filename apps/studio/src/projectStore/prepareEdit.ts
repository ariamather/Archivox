import type { ProjectLivePreparationSession } from "./session.ts";
import {
  type ProjectEditIntent, type Commit, type MutationRef, type Expected, type ProjectRecordSideRow,
  type ProjectRecordRef, type ProjectHead, encodeProjectEditIntent, type ProjectRecordAppendFacts,
  planProjectPathReplay, validateProjectRecordGeometry, writeProjectRecordGeometry, appendProjectPath,
  deriveProjectRecordHeads, type ProjectPathCheckpoint, projectHeadToken, encodeProjectDeletion,
  sameProjectExpected, stageProjectRecordSides, MAX_PROJECT_RESULT_BYTES, type ProjectPathOperation,
  readProjectPath, readProjectBaseMetadata, decodeProjectPathNode, type ProjectPathBranch, openProjectPath,
  type ProjectPathMove, type ProjectRecordNavigationFacts, ProjectRecordMetadataReader, moveProjectPath,
} from "./records.ts";
import {
  type ProjectRecordLibraryAction, type ProjectRecordCommitPlan, type WithSuccessor,
  type ProjectRecordSubmission, type WithReaderPin, type ProjectRecordEditSession,
  type ProjectRecordTransitionLookups, type ProjectRecordEditScope, type ProjectRecordTransitionCounts,
  encodeProjectRecordEditScope, PROJECT_EDIT_SCOPE_TAG, type ProjectRecordPreparationSession,
} from "./commit.ts";
import { type ProjectLiveWriteIntent, type StudioProjectWriteFacts, invalidStudioProjectOperation } from "./scope.ts";
import {
  type PreparedStep, baseHistoryMetadata, type WorkflowStateRef, applyStepMetadata, sameWorkflowRef,
  type HistoryMetadata,
} from "../../../../packages/core/src/historySteps.ts";
import {
  type HistoryPoint, CHECKPOINT_HISTORY_STEPS, CHECKPOINT_HISTORY_BYTES,
} from "../../../../packages/core/src/historyReplay.ts";
import type { ScenePatch } from "../../../../packages/core/src/index.ts";
import {
  type Hash, type RecordRef, sameRecordRef, recordRef, canonicalJsonBytes,
} from "../../../../packages/project-file/src/v6Records.ts";
import { type WorkflowRecordLookup, createWorkflowIndexWriter } from "../../../../packages/project-file/src/v6Workflow.ts";
import { writeV6ProjectNamedParts } from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import { projectSizeFits } from "../projectSize.ts";
import {
  writeV6HistoryStep, V6_HISTORY_STEP, writeV6HistoryCheckpoint,
} from "../../../../packages/project-file/src/v6History.ts";

type Edit = ProjectRecordEditRequest["operation"];

type EditArgs<K extends "append" | "update"> = Omit<Extract<Edit, { kind: K }>, "session"> & Readonly<{
  /** Intern the changed attachment descriptor in this preparation session. */
  stageAttachments?(session: ProjectLivePreparationSession, signal: AbortSignal): Promise<ProjectEditIntent["attachments"]>;
}>;

export type StudioProjectEdit = Exclude<Edit, { kind: "append" | "update" }> | EditArgs<"append"> | EditArgs<"update">;

export function studioEditMutation(operation: StudioProjectEdit,
  libraryAction?: ProjectRecordLibraryAction): ProjectLiveWriteIntent["mutation"] {
  switch (operation.kind) {
    case "append": return { kind: "append", ...(operation.branchId !== undefined && { branchId: operation.branchId }) };
    case "copy": return { kind: "copy", id: operation.id, at: operation.at };
    case "move": return { kind: "move", cursor: operation.cursor };
    case "update": {
      const { size, summary } = operation;
      return { kind: "update", ...(summary?.archived !== undefined && { archive: summary.archived }),
        ...(size.kind === "resize" && { resize: [size.after.width, size.after.height, size.after.length] as const }) };
    }
    case "none": return { kind: "none", ...(libraryAction?.kind === "setArchived" && { archive: libraryAction.archived }) };
    case "delete": return { kind: "delete" };
  }
}

export async function prepareStudioProjectEdit(session: ProjectLivePreparationSession, operation: StudioProjectEdit,
  facts: StudioProjectWriteFacts, signal: AbortSignal) {
  if (!session.prior || facts.expected === null || facts.refsDigest === null) invalidStudioProjectOperation("missing pinned prior head");
  const { projectId, opId, expected, refsDigest, origin, activeWorkflow, sides, result } = facts;
  let bound: Edit;
  if (operation.kind === "append" || operation.kind === "update") {
    const { stageAttachments, ...fields } = operation;
    const attachments = stageAttachments ? await stageAttachments(session, signal) : fields.attachments;
    bound = { ...fields, attachments, session: facts.edit?.session ?? null };
  } else {
    bound = operation;
  }
  const guard = activeWorkflow?.archived === true ? null : activeWorkflow;
  return prepareProjectRecordEdit(session, { projectId, opId, expected, refsDigest, origin, guard, operation: bound, sides, result },
    { ...session.prior, signal });
}

export type ProjectLivePlan = (session: ProjectLivePreparationSession) => Promise<ProjectRecordCommitPlan>;

export type PreparedProjectLiveWrite = Readonly<{
  /** Keep this exact signed control until the FIFO has a confirmed outcome or has reconciled it. */
  input: Commit;
  submit(): Promise<WithSuccessor<ProjectRecordSubmission>>;
  cancel(): Promise<void>;
  uncommitted?(): Promise<boolean>;
}>;

export type PreparedProjectPinWrite = Omit<PreparedProjectLiveWrite, "submit"> & Readonly<{
  submit(): Promise<WithReaderPin<ProjectRecordSubmission>>;
}>;

/** Capture the exact FIFO draft and its S1 preparation together, without exporting or preparing the edit again. */
export type ProjectRecordAppendDraft = Readonly<Pick<PreparedStep, "patch" | "step" | "afterRoot"> & { before: HistoryPoint }>;

type EditsEdit = Pick<ProjectEditIntent, "size" | "summary" | "updated" | "attachments"> & Readonly<{
  session: ProjectRecordEditSession | null;
}>;

type EditOperation = Readonly<
  | ({ kind: "append"; draft: ProjectRecordAppendDraft; branchId?: string } & EditsEdit)
  | ({ kind: "update" } & EditsEdit)
  | { kind: "move"; cursor: number; updated: number; patch?: Extract<ScenePatch, { kind: "move" }> }
  | Extract<MutationRef, { kind: "copy" | "none" }>
  | { kind: "delete" }
>;

type Binding = Readonly<{ projectId: string; opId: string; expected: Expected; refsDigest: Hash }>;

export type ProjectRecordEditRequest = Binding & Pick<Commit, "origin" | "guard"> & Readonly<{
  operation: EditOperation; sides?: Readonly<{ checks: Commit["sideChecks"]; rows: readonly ProjectRecordSideRow[] }>;
  result?: unknown;
}>;

export type ProjectRecordEditOptions = Readonly<{
  /** Hash lookup under a live pin for exactly the captured head. Consumed by retained metadata navigation. */
  lookupPriorWorkflow: WorkflowRecordLookup;
  /** An indexed, library-wide reservation read. Required for an append. */
  hasNodeId?: ProjectRecordTransitionLookups["hasNodeId"]; signal?: AbortSignal;
}>;

type Scope = Readonly<{ ref: ProjectRecordRef<10>; sessionId: string; mode: ProjectRecordEditScope["mode"]; selectionRevision: number; writeDomainRevision: number; protectionRevision: number }>;

type EditsAppend = Readonly<{
  step: ProjectRecordRef<6>; stepBytes: number; nodeId: string;
  checkpoint: Readonly<{ ref: ProjectRecordRef<7>; blockCount: number; pageCount: number;
    priorCounts: ProjectRecordTransitionCounts }> | null;
}>;

/** Local facts for the trusted caller. The backend verifies the same operation with its own live authority. */
export type ProjectRecordEditFacts = Binding & Readonly<{ scope: Scope | null; append: EditsAppend | null; }>;

type EditFields = Readonly<{ intent: ProjectEditIntent; ref: ProjectRecordRef<10>; scope: Scope | null; size: ProjectHead["summary"]["size"]; attachments: ProjectHead["refs"]["attachments"] }>;

type Context = Readonly<{ before: ProjectHead; request: ProjectRecordEditRequest; records: EditRecords; options: ProjectRecordEditOptions }>;

type Produced = Readonly<{ mutation: ProjectRecordCommitPlan["mutation"]; next: ProjectRecordCommitPlan["next"]; scope?: Scope | null; append?: EditsAppend }>;

function headMatchesPatch(head: Pick<ProjectHead, "cursor" | "latestVersion" | "revision" | "blockRevision">, from: ScenePatch["from"]) {
  return head.cursor === from.cursor && head.latestVersion === from.latestVersion && head.revision === from.revision &&
    head.blockRevision === from.blockRevision;
}

async function stageEditFields({ before, records, request }: Context, edit: Extract<EditOperation, EditsEdit>): Promise<EditFields> {
  const { session, updated, size, summary, attachments } = edit;
  const target = size.kind === "keep" ? before.summary.size : size.after;
  if (!session && (edit.kind === "append" || size.kind !== "keep")) invalidProjectRecordEdit("missing edit session");
  let scope: Scope | null = null;
  if (session) {
    const { id: sessionId, selection, writeRange, selectionRevision, writeDomainRevision, protectionRevision } = session;
    const mode = size.kind !== "resize" ? "edit" : request.origin === "workflow" ? "workflowExpansion" : "manualResize";
    const { raw } = encodeProjectRecordEditScope({ tag: PROJECT_EDIT_SCOPE_TAG, sessionId, mode, selection, writeRange });
    const ref = editRecordRef(await records.stage(10, raw), 10);
    scope = Object.freeze({ ref, sessionId, mode, selectionRevision, writeDomainRevision, protectionRevision });
  }
  const permissions = scope && { scope: scope.ref, selectionRevision: scope.selectionRevision, writeDomainRevision: scope.writeDomainRevision };
  const intent: ProjectEditIntent = { formatVersion: 3, kind: "editIntent", updated, size, permissions,
    ...(summary !== undefined && { summary }), ...(attachments !== undefined && { attachments }) };
  const { raw } = encodeProjectEditIntent(intent);
  const ref = editRecordRef(await records.stage(10, raw), 10);
  return { ref, scope, intent, size: target, attachments: attachments === undefined ? before.refs.attachments : attachments };
}

function checkAppendDraft(before: ProjectHead, draft: ProjectRecordAppendDraft) {
  const { patch, step, before: point, afterRoot } = draft;
  const version = before.cursor + 1;
  const after = { cursor: version, latestVersion: version, revision: before.revision + 1,
    blockRevision: before.blockRevision + Number(step.blockCount !== 0) };
  if (patch.kind !== "append" || patch.at !== before.cursor || !headMatchesPatch(before, patch.from) ||
      !headMatchesPatch(after, patch.to) || patch.cells.length !== step.blockCount ||
      point.version !== before.cursor || point.id !== (before.headEditId ?? before.baseId) ||
      step.version !== version || step.parentId !== point.id || afterRoot.token.cursor !== version ||
      afterRoot.token.blockRevision !== after.blockRevision || point.root.token.cursor !== before.cursor ||
      point.root.token.blockRevision !== before.blockRevision) invalidProjectRecordEdit("S1 draft binding");

}

function checkAddress(expected: RecordRef, actual: RecordRef) {
  if (!sameRecordRef(expected, actual)) invalidProjectRecordEdit("S1 prior metadata address");
}

const emptyWorkflow = baseHistoryMetadata([], undefined).workflow;

/** Seed the existing U1 writer with the pinned index before writing a delta. Reused part chunks remain on the pin. */
function workflowWriter(prior: WorkflowStateRef, priorRef: ProjectHead["refs"]["workflow"], records: EditRecords) {
  const cache = new WeakMap<WorkflowStateRef, ProjectRecordRef<10>>();
  let seeding = priorRef !== null;
  const writer = createWorkflowIndexWriter((type, raw) => seeding ? records.remember(recordRef(type, raw)) : records.intern(type, raw));
  return async (state: WorkflowStateRef) => {
    if (seeding && priorRef) {
      checkAddress(priorRef, await writer.write(prior));
      cache.set(prior, priorRef);
      seeding = false;
    }
    const found = cache.get(state);
    if (found) return found;
    const ref = editRecordRef(await writer.write(state), 10);
    cache.set(state, ref);
    return ref;
  };
}

async function stageParts(context: Context, previous: HistoryPoint["metadata"], next: HistoryPoint["metadata"], size: EditFields["size"]) {
  const { before, records } = context;
  const { signal } = records;
  if (before.refs.parts) {
    const ref = await writeV6ProjectNamedParts(previous.parts.values(), before.summary.size,
      (type, raw) => records.remember(recordRef(type, raw)), { signal });
    checkAddress(before.refs.parts, ref);
  }
  return next.parts.size ? editRecordRef(await writeV6ProjectNamedParts(next.parts.values(), size, records.intern, { signal }), 10) : null;
}

type Path = Awaited<ReturnType<typeof openProjectRecordEditPath>>;

async function forkFacts({ before, records }: Context, prior: Path, captured: HistoryPoint): Promise<ProjectRecordAppendFacts["fork"]> {
  if (before.cursor === before.latestVersion) return null;
  const { base, cursor, path } = prior;
  const latest = await projectRecordEditNavigation(before, prior, await projectRecordEditMove(prior, before.latestVersion), records, captured.metadata);
  const { target, anchor, checkpoint } = await path(planProjectPathReplay({ base, cursor: cursor.token, latest: cursor.token }));
  return { latest, retainedCheckpoint: { target, anchor, checkpoint } };
}

async function append(context: Context, edit: Extract<EditOperation, { kind: "append" }>): Promise<Produced> {
  const { before, records, options, request } = context;
  const { signal, read, intern, stage } = records;
  const { draft, branchId } = edit;
  const { step, afterRoot, before: captured } = draft;
  checkAppendDraft(before, draft);
  if ((before.cursor < before.latestVersion) !== (branchId !== undefined)) invalidProjectRecordEdit("fork target");
  if (await options.hasNodeId?.(before, step.id, signal) !== false) invalidProjectRecordEdit("occupied or unchecked S1 node ID");
  const prior = await openProjectRecordEditPath(before, records);
  const fields = await stageEditFields(context, edit);
  const { size, scope, intent, attachments } = fields;
  validateProjectRecordGeometry(size, prior.baseMetadata.origin);
  if (!projectSizeFits(before.summary.size, size)) invalidProjectRecordEdit("append shrinks project");
  const { base, baseMetadata, branch, cursor, path } = prior;
  const next = applyStepMetadata(captured.metadata, step.metadata, true, signal);
  const geometry = await writeProjectRecordGeometry({ priorRoot: before.refs.current, readPrior: read, step, priorSize: before.summary.size, targetSize: size }, intern, { signal });
  if (afterRoot.blockCount !== captured.root.blockCount + geometry.liveBlockDelta ||
      afterRoot.pageCount !== captured.root.pageCount + geometry.pageDelta) invalidProjectRecordEdit("S1 resulting geometry counts");
  const writeWorkflow = workflowWriter(captured.metadata.workflow, before.refs.workflow, records);
  const workflowHash = async (state: WorkflowStateRef) => (await writeWorkflow(state)).hash;
  // The signed type-6 step root must belong to this lease. Other codecs can reuse verified prior records.
  const stepRef = editRecordRef(await writeV6HistoryStep(step,
    (type, raw) => type === V6_HISTORY_STEP ? stage(type, raw) : intern(type, raw), workflowHash), V6_HISTORY_STEP);
  const checkpoint = await stageCheckpoint(context, prior, draft, next, geometry.root, workflowHash);
  const successor = await path(appendProjectPath(branch, { step: { step, ref: stepRef }, root: geometry.root, currentTitle: before.summary.title, checkpoint: checkpoint ?? undefined, hasNodeId: id => id !== step.id }));
  const address = editRecordRef(await stage(10, successor.raw), 10);
  const parts = step.metadata.parts.length ? await stageParts(context, captured.metadata, next, size) : before.refs.parts;
  let workflow = before.refs.workflow;
  if (step.metadata.workflow) workflow = sameWorkflowRef(next.workflow, emptyWorkflow) ? null : await writeWorkflow(next.workflow);
  const fork = await forkFacts(context, prior, captured);
  const mutation = { kind: "append", path: address, step: stepRef, intent: fields.ref, ...(branchId !== undefined && { branchId }) } as const;
  const facts = { kind: "append", base, baseMetadata, cursor, successor, step: { step, ref: stepRef }, checkpoint, fork, intent, size, attachments, effective: { current: geometry.root, parts, workflow } } as const;
  const { primary: nextHead } = deriveProjectRecordHeads({ before, projectId: request.projectId, mutation, facts });
  return { mutation, next: nextHead, scope, append: { step: stepRef, stepBytes: step.bytes, nodeId: step.id, checkpoint: checkpoint && checkpointFacts(before, draft, checkpoint) } };
}

async function stageCheckpoint({ records }: Context, { cursor }: Path, draft: ProjectRecordAppendDraft,
  metadata: HistoryPoint["metadata"], root: ProjectRecordRef<2>, writeWorkflow: (state: WorkflowStateRef) => Promise<Hash>):
  Promise<ProjectPathCheckpoint | null> {
  const { step, afterRoot } = draft;
  const prior = cursor.record?.node;
  if (step.version - (prior?.checkpointPosition ?? 0) < CHECKPOINT_HISTORY_STEPS &&
      step.bytes + (prior?.bytesSinceCheckpoint ?? 0) < CHECKPOINT_HISTORY_BYTES) return null;
  const { id, version } = step;
  const ref = await writeV6HistoryCheckpoint({ id, version, root: afterRoot, metadata }, root, records.intern, writeWorkflow);
  return { ref, checkpoint: { id, version, metadata, pageDirectory: root, blockCount: afterRoot.blockCount, pageCount: afterRoot.pageCount } };
}

function checkpointFacts(before: ProjectHead, draft: ProjectRecordAppendDraft, checkpoint: ProjectPathCheckpoint) {
  const { blockCount, pageCount } = checkpoint.checkpoint;
  return Object.freeze({ ref: editRecordRef(checkpoint.ref, 7), blockCount, pageCount,
    priorCounts: Object.freeze({ projectId: before.id, head: Object.freeze(projectHeadToken(before)), refsDigest: before.refsDigest,
      liveBlocks: draft.before.root.blockCount, pages: draft.before.root.pageCount }) });
}

async function move(context: Context, operation: Extract<EditOperation, { kind: "move" }>): Promise<Produced> {
  const { before, records } = context;
  const prior = await openProjectRecordEditPath(before, records);
  const movement = await projectRecordEditMove(prior, operation.cursor);
  const { patch } = operation;
  if (patch && (patch.kind !== "move" || !headMatchesPatch(before, patch.from) || patch.to.cursor !== operation.cursor)) invalidProjectRecordEdit("S1 move binding");
  const path = movement.to.token.path;
  const mutation = { kind: "move", cursor: operation.cursor, updated: operation.updated, path: path && editRecordRef(path, 10), blocksChanged: movement.blocksChanged } as const;
  const navigation = await projectRecordEditNavigation(before, prior, movement, records);
  const { primary: next } = deriveProjectRecordHeads({ before, projectId: before.id, mutation, facts: { kind: "move", ...navigation } });
  if (patch && ("kind" in next || !headMatchesPatch(next, patch.to))) invalidProjectRecordEdit("S1 move result");
  return { mutation, next };
}

async function produce(context: Context): Promise<Produced> {
  const { before, request, records } = context;
  const { operation, projectId, opId } = request;
  switch (operation.kind) {
    case "append": return append(context, operation);
    case "move": return move(context, operation);
    case "update": {
      const { intent, ref, size, scope, attachments } = await stageEditFields(context, operation);
      const mutation = { kind: "update", intent: ref } as const;
      const { primary: next } = deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "update", intent, size, effective: before.refs, attachments } });
      return { mutation, next, scope };
    }
    case "copy": {
      let latest = null;
      if (operation.at === "latest" && before.cursor < before.latestVersion) {
        const prior = await openProjectRecordEditPath(before, records);
        latest = await projectRecordEditNavigation(before, prior, await projectRecordEditMove(prior, before.latestVersion), records);
      }
      const { id, at, updated } = operation;
      const mutation = { kind: "copy", id, at, updated } as const;
      const { primary: next } = deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "copy", latest } });
      return { mutation, next };
    }
    case "delete": {
      const deletion = { formatVersion: 3, kind: "delete", projectId, opId, before: projectHeadToken(before) } as const;
      const { raw } = encodeProjectDeletion(deletion);
      const mutation = { kind: "delete", tombstone: editRecordRef(await records.stage(10, raw), 10) } as const;
      const { primary: next } = deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "delete", deletion } });
      return { mutation, next };
    }
    case "none": {
      const mutation = { kind: "none" } as const;
      const { primary: next } = deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "none" } });
      return { mutation, next };
    }
  }
}

/** Use within prepareProjectRecordWrite while its caller owns the FIFO, head pin and operation authority. */
export async function prepareProjectRecordEdit(session: ProjectRecordPreparationSession, request: ProjectRecordEditRequest,
  options: ProjectRecordEditOptions): Promise<Readonly<{ plan: ProjectRecordCommitPlan; facts: ProjectRecordEditFacts }>> {
  const { projectId, opId, expected, refsDigest, origin, guard, sides } = request;
  const { head: before } = session;
  const { signal } = options;
  signal?.throwIfAborted();
  if (!before || before.id !== projectId || !sameProjectExpected(before, expected) || before.refsDigest !== refsDigest) invalidProjectRecordEdit("captured head");
  const bound = { projectId, opId, expected: Object.freeze(projectHeadToken(before)), refsDigest };
  const sideChecks = structuredClone(sides?.checks ?? []);
  const records = projectRecordEditRecords(session, options.lookupPriorWorkflow, signal);
  const { mutation, next, scope, append } = await produce({ before, request, options, records });
  const sideRefs = await stageProjectRecordSides(projectId, sideChecks, sides?.rows ?? [], records.stage, { signal });
  let result: ProjectRecordRef<10> | undefined;
  if (request.result !== undefined) {
    const raw = canonicalJsonBytes(request.result);
    if (raw.byteLength > MAX_PROJECT_RESULT_BYTES) invalidProjectRecordEdit("result byte limit");
    result = editRecordRef(await records.stage(10, raw), 10);
  }
  signal?.throwIfAborted();
  const plan = { mutation, next, origin, guard, sideChecks, sideRefs, ...(result !== undefined && { result }) };
  const facts = Object.freeze({ ...bound, scope: scope ?? null, append: append ? Object.freeze(append) : null });
  return { plan, facts };
}

export function invalidProjectRecordEdit(reason: string): never {
  throw new TypeError(`Invalid project record edit preparation: ${reason}`);
}

export function editRecordRef<T extends number>(ref: RecordRef, type: T): ProjectRecordRef<T> {
  if (ref.type !== type) invalidProjectRecordEdit("record type");
  return Object.freeze({ ...ref, type });
}

/** Reuse records actually read from the pin, and keep only addresses of outputs across batches. */
export function projectRecordEditRecords(session: ProjectRecordPreparationSession, lookup: WorkflowRecordLookup, signal?: AbortSignal) {
  const known = new Map<string, RecordRef>();

  function remember(ref: RecordRef) {
    const prior = known.get(ref.hash);
    if (prior && !sameRecordRef(prior, ref)) invalidProjectRecordEdit("record address collision");
    known.set(ref.hash, ref);
    return ref;
  }

  async function read(ref: RecordRef) {
    signal?.throwIfAborted();
    const raw = await session.readRecord(ref);
    remember(ref);
    return raw;
  }

  const lookupWorkflow: WorkflowRecordLookup = async hash => {
    signal?.throwIfAborted();
    const { header, raw } = await lookup(hash);
    if (header.hash !== hash || header.type !== 10 || !sameRecordRef(header, recordRef(10, raw))) {
      invalidProjectRecordEdit("pinned workflow address");
    }
    return { header: remember(header), raw };
  };

  async function stage(type: number, raw: Uint8Array) {
    signal?.throwIfAborted();
    const ref = await session.intern(type, raw);
    if (!sameRecordRef(ref, recordRef(type, raw))) invalidProjectRecordEdit("staged record address");
    return remember(ref);
  }

  async function intern(type: number, raw: Uint8Array) {
    const ref = recordRef(type, raw);
    return known.has(ref.hash) ? remember(ref) : stage(type, raw);
  }

  return { read, lookupWorkflow, remember, stage, intern, signal };
}

export type EditRecords = ReturnType<typeof projectRecordEditRecords>;

export async function openProjectRecordEditPath(before: ProjectHead, records: EditRecords) {
  const { read, signal } = records;
  const path = <T>(operation: ProjectPathOperation<T>) => readProjectPath(operation, read, signal);
  const baseMetadata = await readProjectBaseMetadata(read, before.refs.baseMetadata, before.summary.size);
  const tip = before.refs.tip && decodeProjectPathNode(before.refs.tip, await read(before.refs.tip));
  const checkpointPosition = tip?.node.checkpointPosition ?? 0;
  const base = { baseId: before.baseId, root: before.refs.base, title: baseMetadata.title,
    checkpoint: checkpointPosition === 0 ? before.checkpoint : null };
  const branch: ProjectPathBranch = { base, cursor: { position: before.cursor, editId: before.headEditId, path: before.refs.cursorNode },
    latest: { position: before.latestVersion, editId: before.latestEditId, path: before.refs.tip } };
  const { cursor } = await path(openProjectPath(branch));
  if (!sameRecordRef(cursor.root, before.refs.current)) invalidProjectRecordEdit("pinned cursor root");
  return { base, baseMetadata, branch, cursor, path };
}

/** Only cursor navigation and preserving the tip of a fork need to recover retained metadata. */
export async function projectRecordEditNavigation(before: ProjectHead, prior: Awaited<ReturnType<typeof openProjectRecordEditPath>>,
  move: ProjectPathMove, records: EditRecords, captured?: HistoryMetadata): Promise<ProjectRecordNavigationFacts> {
  const { base, baseMetadata, branch } = prior;
  if (!move.direction) return { base, baseMetadata, move, effective: before.refs, titleStep: null };
  const { read, lookupWorkflow, signal, intern } = records;
  const metadata = new ProjectRecordMetadataReader(before.summary.size, read, lookupWorkflow, { signal });
  const current = captured ?? (await metadata.replay(baseMetadata, branch)).metadata;
  await metadata.verifyEffectiveRefs(current, before.refs);
  const target = await metadata.replay(baseMetadata, branch, move.to.token.position);
  const refs = await metadata.deriveEffectiveRefs(target.metadata, intern, current);
  const titleStep = move.titleEdge ? await metadata.readStep(move.titleEdge.node.step) : null;
  return { base, baseMetadata, move, titleStep, effective: { ...refs, current: editRecordRef(move.to.root, 2) } };
}

export function projectRecordEditMove(prior: Awaited<ReturnType<typeof openProjectRecordEditPath>>, position: number) {
  return prior.path(moveProjectPath(prior.branch, position));
}
