import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { SceneHistory, SceneOverlay, ScenePatch } from "../../../../packages/core/src/index.ts";
import { editError, EditOperationError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index.ts";
import type { InspectionSettings } from "../../../../packages/project-file/src/inspection.ts";
import { perf } from "../perf.ts";
import { afterStage } from "../projectPersistenceDraft.ts";
import { ProjectEditQueue, projectEditCapacity, projectEditUpdates, type ProjectQueueDraft, type ProjectQueueState } from "../projectEditQueue.ts";
import { bindColdHistoryHead, prepareColdHistoryMove } from "../historyMove.ts";
import {
  studioProjectScope, type ProjectLiveScope, checkProjectLiveScope, projectDocumentScope,
  refreshProjectDocumentVisibility, projectDocumentDatabase,
} from "../projectStore/scope.ts";
import {
  type ProjectLiveReader, openProjectStorageReader, readProjectHead, readConfirmedLiveSelection,
  captureProjectSessionAuthority, ProjectSessionPolicySlot,
  type ProjectSessionGesturePolicy, type ProjectSessionPolicy, ProjectSessionPin, ProjectSessionPins,
  readSessionAttachments, readSessionSuccessor, sameProjectSource, verifyOpenedProjectHead,
  type ProjectSessionSelection, ProjectSessionMoves,
} from "../projectStore/session.ts";
import {
  copySessionProject, createSessionProject, type NewSessionProject,
} from "../projectStore/edits.ts";
import {
  projectHeadToken, sameProjectExpected, sameProjectGuard, type Commit, type Expected,
  type ProjectCommitReceipt, type ProjectHead,
} from "../projectStore/records.ts";
import { projectSceneProjection, type ProjectSceneProjection } from "../projectSceneProjection.ts";
import { commitProjectResize, type ProjectResizeRequest } from "../projectResizeStorage.ts";
import { sameProjectSize } from "../projectSize.ts";
import { matchesSavedHead, ProjectConflictError, projectConflict, projectPatchPredecessor, sameProjectScene } from "../projectWriteSet.ts";
import { demoSize } from "../scene.ts";
import { confirmProjectPatch, type ConfirmedSceneWrite } from "../projectWriteSet.ts";
import { getProjectStorageOperations } from "../projectStore/binding.ts";
import { listProjectStorage, loadProjectScene, ProjectStorageReadOnlyError, type ProjectRecord } from "../storage.ts";
import { readBlueprint, documentMetadataOnly } from "../projectFiles.ts";
import type { WorkflowRunRead } from "../workflow/workflowBoardState.ts";
import { confirmedHistoryAccess } from "./confirmedHistory.ts";
import { ConfirmedReadPublication } from "./confirmedReadPublication.ts";
import {
  matchesConfirmedHead, matchesConfirmedHistory, reachesConfirmedHead, type ReadableHead,
} from "./confirmedRead.ts";
import { beginEdit, beginOpen, bindEditMeasurement, editMeasurement, measureEditRejection, measureFeedback,
  measureOpening, type EditMeasurement, type OpenMeasurement } from "./sessionPerformance.ts";

async function loadOpenedSessionProject(id: string, scope: ProjectLiveScope, decoded?: SchematicDocument,
  decodedHead?: ProjectHead) {
  // Start the preferred native open before the concurrent catalog request.
  if (projectDocumentDatabase()) await refreshProjectDocumentVisibility(scope, id);
  const { record, head, history } = await loadProjectScene(id, scope);
  if (record.archived) throw new Error("请恢复这个工程后再打开。");
  const pin = new ProjectSessionPin(head, scope);
  try {
    const reader = await pin.reader(scope);
    const exactDocument = decoded && (!decodedHead || sameProjectSource(head, decodedHead)) ? decoded : undefined;
    const [selection, document] = await Promise.all([
      readConfirmedLiveSelection(reader, head.cursor, scope.signal),
      exactDocument ?? (record.source ? readBlueprint(record.sourceFormat ?? "schem", record.source, scope.signal) : undefined),
    ]);
    await verifyOpenedProjectHead(head, scope);
    return { project: { ...record, history, head, selection, document: document && documentMetadataOnly(document) }, pin };
  } catch (error) {
    pin.close(error);
    throw error;
  }
}

export type Project = Readonly<Pick<ProjectRecord, "expandable" | "id" | "title" | "size" | "source" | "generation" |
  "origin" | "archived" | "sourceFormat" | "inspection" | "programState" | "workflowMode"> & {
  history: ProjectSceneProjection;
  document?: SchematicDocument;
  worldOrigin?: SchematicDocument["offset"];
}>;
export type OpenProject = Omit<Project, "history"> & { history: SceneHistory; head: ProjectHead; selection: ProjectSessionSelection };
export type ProjectList = Pick<ProjectRecord, "expandable" | "id" | "title" | "updated" | "generation" | "archived">[];
export type StageProjectEdit = (history: Pick<SceneOverlay, "stageEdit" | "stageMove" | "stageRetitle" | "version" | "latestVersion">, currentTitle?: string) => ScenePatch | undefined;
type Activate = (opened: OpenProject, layer?: number, opening?: OpenMeasurement, recovered?: ProjectSceneProjection) => void;
type Writer = ProjectEditQueue<EditMeasurement>;
type BusyOptions = { saving?: boolean; recovery?: boolean };
type SessionLifetime = { id: string; lifetime: AbortController };
type QueueReadEvidence = { head: ProjectHead; patch?: ScenePatch; refreshAttachments: boolean; pending?: Promise<void> };
type ActiveSession = SessionLifetime & {
  writer: Writer; reads: ConfirmedReadPublication; writerLifetime: AbortController; pins: ProjectSessionPins; policy: ProjectSessionPolicySlot;
  accepted: ProjectHead; readEvidence?: QueueReadEvidence; moves: ProjectSessionMoves;
};
type SessionView = { project: Project; handle: ProjectSessionHandle };
type Busy = { label: string; saving?: boolean };
type BusyLock = { owns: () => boolean; release: () => void; scope: ProjectLiveScope };
type RefreshDelivery = ProjectLiveScope & { expected?: Expected };
type ProjectAttachments = Pick<Project, "source" | "document" | "inspection" | "programState">;
type ResizeOperation = Pick<ProjectResizeRequest, "target" | "readScope" | "verifyCurrent" | "origin">;
type ReadOnlyEntry = Pick<ProjectStorageReadOnlyError["entry"], "projectId" | "reason"> & { summary?: ProjectList[number] };

function changedProject() {
  return new Error("工程已切换。");
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function listenForProjectUpdates(name: string, receive: (event: MessageEvent) => void) {
  if (typeof BroadcastChannel !== "function") return null;
  const channel = new BroadcastChannel(name);
  channel.onmessage = receive;
  return channel;
}

function selectProject(id: string) {
  try { localStorage.setItem("voxel:last-project", id); } catch { /* 工程仍可通过本机工程库打开。 */ }
}

function lastProject() {
  try { return localStorage.getItem("voxel:last-project"); } catch { return null; }
}

function sceneHead(head: ProjectHead) {
  return { projectId: head.id, generation: head.generation, revision: head.revision };
}

function adoptPatch(writer: Writer, change: ConfirmedSceneWrite) {
  return confirmProjectPatch(confirmedScene(writer), change) && writer.adopt(change.head);
}

function combinedSignal(...signals: (AbortSignal | undefined)[]) {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => signal !== undefined));
}

function queueDirty(state?: ProjectQueueState) {
  return Boolean(state?.unconfirmed || state?.problem);
}

function confirmedScene({ head, history }: Writer) {
  return { head, history };
}

function writerSaving(writer: Writer) {
  return Boolean(writer.unconfirmed || writer.state.running);
}

export function createSession(setView: Dispatch<SetStateAction<SessionView | undefined>>,
  setQueueState: Dispatch<SetStateAction<ProjectQueueState | undefined>>, setBusy: Dispatch<SetStateAction<Busy | undefined>>,
  setError: Dispatch<SetStateAction<string>>, setNotice: Dispatch<SetStateAction<string>>,
  updateProjectList: (next: SetStateAction<ProjectList>) => void, noteReadOnly?: (entry: ReadOnlyEntry) => void) {
  let active: ActiveSession | undefined;
  let view: SessionView | undefined;
  let busy: Busy | undefined;
  let busyLock: BusyLock | undefined;
  let busyVersion = 0;
  let deferredRefresh: SessionLifetime | undefined;
  let dirty = false;
  let pendingDrafts: ScenePatch[] = [];
  let readable: ReadableHead | undefined;
  const readWaiters = new Set<() => void>();
  const queueWaiters = new Set<() => void>();
  const openedPins = new WeakMap<SceneHistory, ProjectSessionPin>();
  const moveSelections = new WeakMap<ScenePatch, ProjectSessionSelection>();
  let scopedGesture: { policy?: ProjectSessionGesturePolicy; route?: ProjectLiveScope; activeWorkflow?: Commit["guard"] } | undefined;
  let updates: BroadcastChannel | null = null;
  let windowLifetime: AbortController | undefined;
  let absoluteMove: AbortController | undefined;

  function currentSession(id?: string) {
    if (active?.id === id && !active?.lifetime.signal.aborted) return active;
  }

  function isCurrent(session: SessionLifetime, writer = active?.writer) {
    return writer !== undefined && currentSession(session.id)?.writer === writer;
  }

  function verifyWriter(session: ActiveSession, writer: Writer) {
    if (!isCurrent(session, writer)) throw changedProject();
  }

  function writerScope(session: SessionLifetime, writer: Writer, signal = session.lifetime.signal): ProjectLiveScope {
    return projectDocumentScope({ signal, verifyCurrent() { if (!isCurrent(session, writer)) throw changedProject(); } });
  }

  function sessionRoute(session: ActiveSession | undefined, signal: AbortSignal, verify?: () => void): ProjectLiveScope {
    const scope = { signal: combinedSignal(signal, windowLifetime?.signal, session?.writerLifetime.signal), verifyCurrent() {
      if (session !== active) throw changedProject();
      verify?.();
    } };
    return projectDocumentScope(scope);
  }

  async function loadOpenedProject(id: string, scope: ProjectLiveScope, decoded?: SchematicDocument, decodedHead?: ProjectHead): Promise<OpenProject> {
    const { project, pin } = await loadOpenedSessionProject(id, scope, decoded, decodedHead);
    openedPins.set(project.history, pin);
    return project;
  }

  function writerReadable(id: string, writer?: Writer) {
    return writer !== undefined && matchesConfirmedHead(readable, id, sceneHead(writer.head));
  }

  function requireCleanQueue(writer: Writer) {
    if (dirty) throw new Error(writer.state.problem ? "工程有未保存改动，请先处理保存问题。" : "工程正在保存，请稍后重试。");
  }

  function requireConfirmed(session: ActiveSession, writer: Writer, allowBusy: boolean) {
    verifyWriter(session, writer);
    requireCleanQueue(writer);
    if (busy && !allowBusy) throw new Error(busy.saving ? "工程正在保存，请稍后重试。" : "工程正在处理，请稍后重试。");
    if (!writerReadable(session.id, writer)) throw new Error("工程已更新，请重新读取。");
    return confirmedScene(writer);
  }

  function beginBusy(label: string, { saving, recovery }: BusyOptions = {}): BusyLock | undefined {
    if (busy || saving && dirty && !recovery) return;
    const owner = { label, saving };
    const lifetime = new AbortController();
    const owns = () => busy === owner;
    const scope = sessionRoute(active, lifetime.signal, () => { if (!owns()) throw new Error("工程操作已结束。"); });
    busy = owner;
    busyVersion++;
    setBusy(owner);
    return busyLock = {
      owns, scope,
      release() {
        if (busy !== owner) return;
        busy = undefined;
        busyLock = undefined;
        lifetime.abort();
        setBusy(undefined);
        const deferred = deferredRefresh;
        deferredRefresh = undefined;
        if (deferred && isCurrent(deferred)) refreshActive();
        void active?.moves.drain();
      },
    };
  }

  async function run(label: string, work: (scope: ProjectLiveScope) => Promise<void>, options: BusyOptions = {}) {
    const lock = beginBusy(label, options);
    if (!lock) return;
    const lifetime = windowLifetime;
    if (!dirty || options.recovery) setError("");
    setNotice("");
    try { await work(lock.scope); }
    catch (failure) { if (lifetime === windowLifetime && !lock.scope.signal.aborted) setError(message(failure)); }
    finally { lock.release(); }
  }

  function readBlocked() {
    const edit = active?.writer.blocked ?? (active?.moves.problem ? "dirty" : undefined);
    return { busy: Boolean(busy), dirty, edit };
  }

  function recordEditRejection(action: string, source: string, input?: EditMeasurement) {
    const reason = busy ? "busy" : active?.writer.blocked ?? "disabled";
    if (reason === "overflow") setError("保存队列已满。请等候几步保存完成后继续编辑。");
    measureEditRejection(view?.project, action, source, reason, input);
  }

  function syncQueueState(writer: Writer) {
    if (active?.writer !== writer) return;
    const { moves } = active;
    const current = writer.state;
    const state = { ...current, pending: current.pending + moves.pending, unconfirmed: current.unconfirmed + moves.pending,
      running: current.running || moves.running, problem: current.problem ?? moves.problem };
    revokeConflict(state);
    dirty = queueDirty(state);
    setQueueState(state);
    for (const check of queueWaiters) check();
  }

  function revokeConflict(state: ProjectQueueState) {
    if (state.winner !== undefined) active?.reads.revoke();
  }

  function revokeDeleted(projectId: string) {
    if (active?.writer.head.id === projectId) active.reads.revoke();
  }

  function saveState() {
    const state = active?.writer.state;
    if (state?.problem || active?.moves.problem) return "dirty";
    return busy?.saving || state?.running || dirty ? "saving" : "idle";
  }

  function publishProject(handle: ProjectSessionHandle, project: Project) {
    view = { handle, project };
    setView(view);
  }

  function savedList({ id, generation, summary: { title, archived, expandable, updated } }: ProjectHead) {
    updateProjectList(rows => [{ id, title, generation, archived, expandable, updated }, ...rows.filter(row => row.id !== id)]);
  }

  function announceHead(head: ProjectHead) {
    updates?.postMessage({ projectId: head.id, head: projectHeadToken(head) });
  }

  function announceDeletion(projectId: string) {
    revokeDeleted(projectId);
    updates?.postMessage({ projectId, head: null });
  }

  function captureGesture(session: SessionLifetime, writer: Writer, policy: ProjectSessionPolicySlot,
    signal: AbortSignal, draft: ProjectQueueDraft) {
    const gesture = scopedGesture;
    const route = writerScope(session, writer, signal);
    const scope = gesture?.route ? studioProjectScope(route, gesture.route) : route;
    const input = { head: writer.head, draft, scope };
    const authority = gesture?.policy ? captureProjectSessionAuthority(gesture.policy, input) : policy.capture(input);
    return Object.freeze({ ...authority, async authorize(attempt: Parameters<typeof authority.authorize>[0]) {
      const capturedSession = currentSession(session.id);
      if (!capturedSession || capturedSession.writer !== writer) throw changedProject();
      await ensureQueueReadEvidence(capturedSession);
      await capturedSession.pins.reader(writer.head, scope);
      if (gesture?.activeWorkflow !== undefined && !sameProjectGuard(attempt.activeWorkflow, gesture.activeWorkflow)) {
        throw new Error("工程工作流已改变，请重新操作。");
      }
      return authority.authorize(attempt);
    } });
  }

  function acceptQueueHead(session: ActiveSession, patch: ScenePatch | undefined, receipt: ProjectCommitReceipt,
    recipeChanged: boolean, successor?: ProjectLiveReader) {
    const { writer, reads, pins, accepted } = session;
    const { head, history } = writer;
    pins.follow(head, undefined, successor);
    const attachmentsChanged = accepted.refs.attachments?.hash !== head.refs.attachments?.hash;
    const moveSelection = patch && moveSelections.get(patch);
    if (!attachmentsChanged && !recipeChanged && (patch?.kind !== "move" || moveSelection)) {
      reads.accept(head, history, patch, moveSelection);
      session.accepted = head;
      return;
    }
    const refreshAttachments = attachmentsChanged && receipt.before?.generation !== accepted.generation;
    session.readEvidence = { head, patch, refreshAttachments };
    void ensureQueueReadEvidence(session)?.catch(error => {
      if (isCurrent(session, writer) && writer.head === head) setError(message(error));
    });
  }

  function ensureQueueReadEvidence(session: ActiveSession) {
    const evidence = session.readEvidence;
    if (!evidence) return;
    const { writer } = session;
    const scope = writerScope(session, writer, session.writerLifetime.signal);
    return evidence.pending ??= readQueueHead(session, evidence.head, scope, evidence.patch, evidence.refreshAttachments)
      .finally(() => { evidence.pending = undefined; });
  }

  async function readQueueHead(session: ActiveSession, head: ProjectHead, scope: ProjectLiveScope,
    patch?: ScenePatch, refreshAttachments = false) {
    const { writer, reads, pins } = session;
    const reader = await pins.reader(head, scope);
    const [selection, attachments] = await Promise.all([
      readConfirmedLiveSelection(reader, head.cursor, scope.signal),
      refreshAttachments ? readSessionAttachments(reader, scope.signal) : undefined,
    ]);
    checkProjectLiveScope(scope);
    if (head !== writer.head || writer.state.winner !== undefined) throw changedProject();
    if (patch) reads.accept(head, writer.history, patch, selection);
    else reads.load(head, writer.history, selection);
    session.accepted = head;
    session.readEvidence = undefined;
    const { project, handle } = view!;
    publishProject(handle, { ...project, ...attachments });
  }

  function installProject(session: SessionLifetime, handle: ProjectSessionHandle, { head, history: openedHistory, selection, ...record }: OpenProject,
    recovered?: ProjectSceneProjection) {
    const previous = view?.project;
    const previousWriter = active?.writer;
    const sameScene = previousWriter?.head.id === head.id && (!previousWriter.pending || Boolean(recovered)) &&
      sameProjectScene(previousWriter.head, head) && previousWriter.head.latestEditId === head.latestEditId &&
      matchesConfirmedHistory(previousWriter.history, previousWriter.head);
    const history = sameScene ? previousWriter.history : openedHistory;
    if (sameScene) history.adoptColdHead(bindColdHistoryHead(head));
    const writerLifetime = new AbortController();
    const signal = combinedSignal(session.lifetime.signal, writerLifetime.signal);
    const policy = new ProjectSessionPolicySlot();
    let retainedScope: ProjectLiveScope | undefined;
    const events: ConstructorParameters<typeof ProjectEditQueue<EditMeasurement>>[2] = {
      current: () => isCurrent(session, writer),
      get retainSuccessor() { return retainedScope ??= writerScope(session, writer, signal); },
      captureAuthority: draft => captureGesture(session, writer, policy, signal, draft),
      changed: () => { syncQueueState(writer); void moves.drain(); },
      superseded: () => refreshActive(),
      sending: step => {
        if (perf && step.measurement) perf.mark("persistStart", { ...step.measurement, opId: step.opId });
      },
      confirmed: (step, receipt: ProjectCommitReceipt, replayed, successor?: ProjectLiveReader) => {
        if (step.patch) pendingDrafts.shift();
        const current = view!.project;
        acceptQueueHead(active!, step.patch, receipt, step.draft.change?.kind === "append" &&
          (step.draft.change.draft.step.metadata.entry?.marker?.startsWith("program-") ?? false), successor);
        const projection = projectSceneProjection(writer.overlay, writer.head, current.history);
        bindEditMeasurement(projection, editMeasurement(current.history));
        publishProject(handle, { ...current, size: writer.head.summary.size, generation: writer.generation, history: projection });
        const edit = step.measurement;
        if (perf && edit) {
          const confirmed = { ...edit, revision: writer.head.revision, generation: writer.head.generation, opId: receipt.opId };
          if (replayed) perf.mark("persistReplayed", confirmed);
          perf.mark("persisted", confirmed);
          perf.checkpoint("persisted", { ...confirmed, blockCount: history.blockCount,
            historyEntries: history.latestVersion, sourceBytes: record.source?.byteLength ?? 0 });
        }
        announceHead(writer.head);
        savedList(writer.head);
      },
    };
    const writer: Writer = new ProjectEditQueue(head, history, events);
    const reads = new ConfirmedReadPublication(session.id, head, history, selection, () => isCurrent(session, writer), saveState);
    const pins = new ProjectSessionPins(writerScope(session, writer, signal));
    const moves = new ProjectSessionMoves(() => isCurrent(session, writer) && !busy && !writer.state.problem, () => syncQueueState(writer));
    const old = active;
    const openedPin = openedPins.get(openedHistory);
    if (!openedPin || !matchesSavedHead(openedPin.head, head)) throw new Error("工程必须从已验证的选定版本打开。");
    try {
      pins.follow(head, openedPin);
    } catch (error) {
      openedPins.delete(openedHistory);
      openedPin.close(error);
      throw error;
    }
    // The retained pin verifies its opening route against the still-readable source session.
    if (old?.id !== session.id) readable = undefined;
    active = { ...session, writer, writerLifetime, reads, pins, policy, moves, accepted: head };
    openedPins.delete(openedHistory);
    old?.writerLifetime.abort(changedProject());
    pendingDrafts = [];
    syncQueueState(writer);
    const projection = sameScene && recovered ? recovered : projectSceneProjection(writer.overlay, head, previous?.history, undefined, !sameScene);
    const next = { ...record, history: projection };
    publishProject(handle, next);
    return next;
  }

  function activate(opened: OpenProject, opening?: OpenMeasurement, recovered?: ProjectSceneProjection) {
    const previous = active;
    const id = crypto.randomUUID();
    const lifetime = new AbortController();
    const handle = bindSession(id, lifetime.signal);
    const next = installProject({ id, lifetime }, handle, opened, recovered);
    previous?.lifetime.abort(changedProject());
    selectProject(opened.id);
    measureOpening(next, opening);
    return handle;
  }

  function awaitConfirmedRead(session: SessionLifetime, head: ProjectHead, delivery?: ProjectLiveScope) {
    if (currentSession(session.id)?.writer.head.id !== head.id) return Promise.reject(changedProject());
    const signal = delivery?.signal ?? session.lifetime.signal;
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        readWaiters.delete(check);
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish(signal.reason ?? changedProject());
      const check = () => {
        const writer = currentSession(session.id)?.writer;
        if (signal.aborted || !writer) abort();
        else if (!writer.pending && !currentSession(session.id)?.moves.pending && writerReadable(session.id, writer) &&
            reachesConfirmedHead(readable, session.id, sceneHead(head))) finish();
      };
      readWaiters.add(check);
      signal.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  function publishReadable(handle: ProjectSessionHandle, project: Project, workflow?: WorkflowRunRead) {
    if (active?.id !== handle.id || view?.project !== project) return;
    const head = project.history.query.token;
    const writer = active.writer;
    // A receipt can advance the writer while React is still rendering the previous head.
    const rendered = { session: handle.id, projectId: head.projectId, generation: head.confirmedGeneration, revision: head.confirmedRevision };
    readable = !writer.pending && !active.moves.pending && active.accepted === writer.head &&
      matchesConfirmedHead(rendered, handle.id, sceneHead(writer.head)) ? rendered : undefined;
    const snapshot = active.reads.present(Boolean(readable), workflow);
    for (const check of readWaiters) check();
    return snapshot;
  }

  async function awaitSettled(session: SessionLifetime) {
    const writer = currentSession(session.id)?.writer;
    if (writer && !writer.pending) await awaitConfirmedRead(session, writer.head);
  }

  function canAdopt(session: ActiveSession, writer: Writer, previous: ProjectHead) {
    return isCurrent(session, writer) && previous === writer.head && session.accepted === previous &&
      !writerSaving(writer) && writer.state.winner === undefined && !session.moves.pending;
  }

  async function adoptSuccessor(session: ActiveSession, writer: Writer, head: ProjectHead, scope: ProjectLiveScope,
    announce: typeof announceHead | null, change?: ConfirmedSceneWrite) {
    const previous = writer.head;
    if (!canAdopt(session, writer, previous) || head.id !== previous.id || head.summary.archived) return false;
    if (matchesSavedHead(previous, head)) return true;
    if (head.generation <= previous.generation || (change ? !projectPatchPredecessor(previous, change) : !sameProjectScene(previous, head))) {
      return false;
    }
    const patch = change?.patch;
    const attachmentsChanged = !sameProjectSource(previous, head);
    const retained = change?.rebase?.successor;
    const needsSelection = retained || attachmentsChanged || patch?.kind === "move" || patch?.edit.meta?.marker?.startsWith("program-");
    const predecessor = attachmentsChanged ? await session.pins.reader(previous, scope) : undefined;
    const evidence = needsSelection ? await readSessionSuccessor(head, scope, predecessor, retained) : undefined;
    try {
      checkProjectLiveScope(scope);
      if (!canAdopt(session, writer, previous) || !(change ? adoptPatch(writer, change) : writer.adopt(head))) return false;
      publishAdoptedHead(writer, patch, evidence?.attachments, announce, evidence, retained);
      return true;
    } finally {
      if (writer.head !== head) evidence?.pin?.close();
    }
  }

  function publishAdoptedHead(writer: Writer, patch?: ScenePatch, attachments?: ProjectAttachments,
    announce: typeof announceHead | null = announceHead, evidence?: { selection: ProjectSessionSelection; pin?: ProjectSessionPin },
    retained?: ProjectLiveReader) {
    const { project: previous, handle } = view!;
    const { head } = writer;
    const { summary, generation } = head;
    const { size } = summary;
    const sameSize = sameProjectSize(size, previous.size);
    const next = { ...previous, ...summary, size: sameSize ? previous.size : size, generation, ...attachments,
      history: projectSceneProjection(writer.overlay, head, previous.history, patch) };
    const { pins, reads } = active!;
    pins.follow(head, evidence?.pin, retained);
    reads.accept(head, writer.history, patch, evidence?.selection);
    active!.accepted = head;
    announce?.(head);
    savedList(head);
    syncQueueState(writer);
    publishProject(handle, next);
  }

  async function refresh(session: ActiveSession, writer: Writer, change?: ConfirmedSceneWrite, lock?: BusyLock, delivery?: RefreshDelivery) {
    const version = busyVersion;
    function canRefresh() {
      if (!isCurrent(session)) return false;
      if (lock) return lock.owns();
      // A passive read that crossed a lock boundary must start again from the settled writer.
      if (busy) deferredRefresh = session;
      else if (version === busyVersion) return true;
      else refreshActive();
      return false;
    }

    const currentWriter = () => canRefresh() && isCurrent(session, writer);
    if (!currentWriter()) return;
    const { id: projectId } = writer.head;
    const route = delivery ?? lock?.scope ?? writerScope(session, writer, session.writerLifetime.signal);
    const scope = studioProjectScope(route, { signal: route.signal, verifyCurrent() {
      if (!currentWriter()) throw changedProject();
    } });
    let next: OpenProject;
    try {
      if (change && await adoptSuccessor(session, writer, change.head, scope, announceHead, change)) {
        if (change.rebase && lock) deferredRefresh = session;
        return awaitConfirmedRead(session, change.head, delivery);
      }
      await refreshProjectDocumentVisibility(scope, projectId);
      const head = await readProjectHead(projectId, scope);
      if (!currentWriter()) return;
      if (change && delivery) throw projectConflict(head);
      if (delivery?.expected && !sameProjectExpected(head ?? null, delivery.expected)) throw projectConflict(head);
      if (head && head.generation <= writer.head.generation) {
        if (head.generation === writer.head.generation && session.accepted !== writer.head && !writerSaving(writer)) {
          await readQueueHead(session, writer.head, scope, undefined, true);
        }
        return delivery ? awaitConfirmedRead(session, writer.head, delivery) : awaitSettled(session);
      }
      if (writer.unconfirmed || session.moves.pending || !head || head.summary.archived) {
        writer.conflict(head ? projectHeadToken(head) : null);
        return;
      }
      if (!change && await adoptSuccessor(session, writer, head, scope, lock ? announceHead : null)) {
        return awaitConfirmedRead(session, head, delivery);
      }
      if (delivery) throw projectConflict(head);
      next = await loadOpenedProject(projectId, scope, !change ? view?.project.document : undefined, writer.head);
    } catch (error) {
      if (delivery || currentWriter()) throw error;
      return;
    }
    if (!canRefresh()) { openedPins.get(next.history)?.close(); return; }
    if (!isCurrent(session, writer) || next.generation <= writer.head.generation) {
      openedPins.get(next.history)?.close();
      await awaitSettled(session);
      return;
    }
    if (writer.unconfirmed || session.moves.pending) {
      openedPins.get(next.history)?.close();
      writer.conflict(projectHeadToken(next.head));
      return;
    }
    installProject(session, view!.handle, next);
    savedList(next.head);
    if (lock) announceHead(next.head);
    return awaitConfirmedRead(session, next.head);
  }

  async function adoptAssetHead(session: ActiveSession, lock: BusyLock, id: string, generation: number) {
    const { writer } = session;
    await refreshProjectDocumentVisibility(lock.scope, id);
    const head = await readProjectHead(id, lock.scope);
    if (!lock.owns() || !isCurrent(session, writer)) return;
    if (writer.head.id !== id) {
      if (head) { savedList(head); announceHead(head); }
      return;
    }
    if (head?.generation !== generation || !sameProjectScene(head, writer.head)) {
      await refresh(session, writer, undefined, lock);
      return;
    }
    if (sameProjectSource(writer.head, head)) {
      if (!writer.adopt(head)) throw changedProject();
      publishAdoptedHead(writer);
    } else {
      const pin = new ProjectSessionPin(head, lock.scope);
      const reader = await pin.reader(lock.scope);
      const selection = await readConfirmedLiveSelection(reader, head.cursor, lock.scope.signal);
      await verifyOpenedProjectHead(head, lock.scope);
      if (!writer.adopt(head)) throw changedProject();
      publishAdoptedHead(writer, undefined, undefined, announceHead, { pin, selection });
    }
    await awaitConfirmedRead(session, head);
  }

  function showQueuedEdit(writer: Writer, handle: ProjectSessionHandle, createNext: () => Project, measurement?: EditMeasurement) {
    const feedback = () => { setError(""); setNotice(""); syncQueueState(writer); };
    if (measurement) {
      measureFeedback(measurement);
      flushSync(feedback);
    } else feedback();
    const next = createNext();
    bindEditMeasurement(next.history, measurement);
    publishProject(handle, next);
    return writer.drain();
  }

  function showStagedPatch(writer: Writer, staged: ScenePatch | undefined | Promise<ScenePatch | undefined>, measurement?: EditMeasurement) {
    return afterStage(staged, patch => {
      if (!patch) {
        if (measurement) perf?.mark("inputNoop", measurement);
        return;
      }
      const { project: previous, handle } = view!;
      pendingDrafts.push(patch);
      return showQueuedEdit(writer, handle, () => ({ ...previous, title: writer.title, generation: writer.generation,
        history: projectSceneProjection(writer.overlay, writer.head, previous.history, patch) }), measurement);
    });
  }

  function stageEdit(writer: Writer, stage: StageProjectEdit, title?: string, measurement?: EditMeasurement, verify?: () => void) {
    return showStagedPatch(writer, writer.stage(stage, title ?? view!.project.title, measurement, verify), measurement);
  }

  function stageInspection(writer: Writer, inspection: InspectionSettings) {
    return afterStage(writer.stageInspection(inspection), accepted => {
      if (!accepted) return;
      const { project: previous, handle } = view!;
      return showQueuedEdit(writer, handle, () => ({ ...previous, inspection, generation: writer.generation }));
    });
  }

  function withGesture<T>(gesture: NonNullable<typeof scopedGesture>, stage: () => T): T {
    const previous = scopedGesture;
    scopedGesture = gesture;
    try { return stage(); }
    finally { scopedGesture = previous; }
  }

  function editableWriter(handle?: ProjectSessionHandle) {
    if (!busy && handle?.isCurrent()) return active?.writer;
  }

  async function withEditableWriter(handle: ProjectSessionHandle | undefined, action: string, started: EditMeasurement | undefined,
    apply: (writer: Writer) => void | Promise<void>, history = false) {
    const writer = editableWriter(handle);
    if (!writer || writer.blocked || active?.moves.problem || !history && active?.moves.pending) {
      recordEditRejection(action, "handler", started);
      return;
    }
    try {
      return await apply(writer);
    } catch (failure) {
      setError(message(failure));
    }
  }

  function edit(handle: ProjectSessionHandle | undefined, action: string, stage: StageProjectEdit, title?: string, started?: EditMeasurement) {
    return withEditableWriter(handle, action, started, writer => stageEdit(writer, stage, title, started ?? beginEdit(action, view!.project)));
  }

  function moveHistory(handle: ProjectSessionHandle | undefined, action: string, destination: (cursor: number, latest: number) => number,
    sameSelection: () => boolean = () => true) {
    return withEditableWriter(handle, action, undefined, writer => {
      const session = active!;
      if (writer.pending + session.moves.pending >= projectEditCapacity) {
        setError("保存队列已满。请等候几步保存完成后继续编辑。");
        return;
      }
      const measurement = beginEdit(action, view!.project);
      const policy = session.policy.bindGesture();
      const relative = action === "undo" || action === "redo";
      const request = new AbortController();
      if (!relative) {
        absoluteMove?.abort();
        absoluteMove = request;
      }
      const signal = combinedSignal(request.signal, session.writerLifetime.signal, session.lifetime.signal);
      const cancelled = () => signal.aborted || !isCurrent(session, writer) || !sameSelection();
      const verify = () => {
        if (cancelled() || busy) throw new Error("工程或选区已改变，请重新操作。");
      };
      return session.moves.enqueue({ cancelled, async prepare(accept) {
        const finish = () => {
          if (absoluteMove === request) absoluteMove = undefined;
          accept();
        };
        try { await replayHistoryMove(session, destination, signal, verify, sameSelection, policy, finish, measurement); }
        catch (error) {
          if (!(error instanceof ProjectConflictError) || cancelled()) throw error;
          // The captured durable head is gone, so this intent cannot be retried in place.
          finish();
          setError(error.message);
        }
      } });
    }, true);
  }

  function waitForIdleQueue(writer: Writer, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        queueWaiters.delete(check);
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish(signal.reason);
      const check = () => {
        if (signal.aborted) abort();
        else if (writer.state.problem) finish(new Error(writer.state.problem));
        else if (!writerSaving(writer)) finish();
      };
      queueWaiters.add(check);
      signal.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  async function replayHistoryMove(session: ActiveSession, destination: (cursor: number, latest: number) => number, signal: AbortSignal,
    verifyScope: () => void, sameSelection: () => boolean, policy: ProjectSessionGesturePolicy, accept: () => void, measurement?: EditMeasurement) {
    const { writer } = session;
    if (writerSaving(writer)) await waitForIdleQueue(writer, signal);
    const { head, history, overlay } = writer;
    const draft = overlay.head;
    const target = destination(draft.cursor, draft.latestVersion);
    const verify = () => {
      signal.throwIfAborted();
      verifyScope();
      if (writer.head !== head || writer.state.problem || writerSaving(writer) ||
          overlay.head !== draft || history.latestVersion !== draft.latestVersion || !matchesConfirmedHistory(history, head)) {
        throw new Error("工程已改变，请重新操作。");
      }
    };
    verify();
    if (target === draft.cursor) { accept(); return showStagedPatch(writer, undefined, measurement); }
    const readScope = projectDocumentScope({ signal, verifyCurrent: verify });
    const reader = await session.pins.reader(head, readScope);
    const move = await prepareColdHistoryMove(history, target, reader, signal);
    if (!move) { accept(); return showStagedPatch(writer, undefined, measurement); }
    const { head: saved, activeWorkflow } = await (await getProjectStorageOperations()).readFacts(head.id, readScope);
    verify();
    if (!sameProjectExpected(move.expected, head) || !matchesSavedHead(saved, head)) throw projectConflict(saved);
    const selection = await readConfirmedLiveSelection(reader, target, signal).catch(async error => {
      await verifyOpenedProjectHead(head, readScope);
      throw error;
    });
    const route = writerScope(session, writer, session.writerLifetime.signal);
    const gesture = { activeWorkflow, policy, route: studioProjectScope(route, { signal: route.signal, verifyCurrent() {
      if (!sameSelection()) throw new Error("工程选区已改变，请重新操作。");
    } }) };
    moveSelections.set(move.patch, selection);
    const patch = withGesture(gesture, () => writer.stagePreparedMove(move.patch, move.title, verify, measurement));
    if (!patch) throw new Error("工程历史改动未能进入保存队列。");
    accept();
    return showStagedPatch(writer, patch, measurement);
  }

  function updateInspection(handle: ProjectSessionHandle | undefined, inspection: InspectionSettings) {
    return withEditableWriter(handle, "inspection", undefined, writer => stageInspection(writer, inspection));
  }

  async function assertCommitted(session: ActiveSession, writer: Writer, verify: () => void, drain: Promise<void>) {
    await drain;
    verify();
    if (writer.state.problem) throw new Error(writer.state.problem);
    await awaitConfirmedRead(session, writer.head);
    verify();
    const { head } = requireConfirmed(session, writer, true);
    return { head, project: view!.project };
  }

  async function resize(session: ActiveSession, lock: BusyLock, request: ResizeOperation) {
    const { writer } = session;
    const scene = requireConfirmed(session, writer, true);
    const project = view!.project;
    const target = Object.freeze({ ...request.target });
    const origin = Object.freeze({ ...request.origin });
    const attachments = scene.head.refs.attachments;
    const source = attachments && project.document ? { attachments, size: project.document.size } : undefined;
    const stillPredecessor = () => lock.owns() && isCurrent(session, writer) &&
      writer.head === scene.head && !writer.pending && !writer.state.running && !writer.state.problem;
    function verifyCurrent() {
      if (!lock.owns() || !isCurrent(session, writer)) throw changedProject();
      if (!stillPredecessor()) throw editError("stale_guards", "工程已更新，请重新打开尺寸调整。");
      request.verifyCurrent();
    }

    let publicationNeeded = false;
    try {
      verifyCurrent();
      const scope = studioProjectScope(lock.scope, { signal: lock.scope.signal, verifyCurrent });
      const input = { scope, head: scene.head, target, origin };
      const authority = origin.kind === "agent" ? captureProjectSessionAuthority(origin.policy, input) :
        session.policy.capture(input);
      const result = await commitProjectResize({ ...request, target, origin, scene, query: project.history.query, source, verifyCurrent, authority });
      publicationNeeded = result.changed || result.status === "superseded";
      if (result.status === "superseded") return result;
      if (!result.changed) return result;
      if (!stillPredecessor() || !writer.adopt(result.head)) {
        throw editError("result_unknown", "尺寸已保存，请重新读取工程。");
      }
      publishAdoptedHead(writer);
      await awaitConfirmedRead(session, result.head);
      publicationNeeded = false;
      return result;
    } catch (error) {
      // A same-key winner can advance storage before the keyed caller recovers its receipt.
      if (error instanceof EditOperationError && ["stale_guards", "result_unknown", "op_id_conflict"].includes(error.code)) publicationNeeded = true;
      throw error;
    } finally {
      if (publicationNeeded && isCurrent(session)) deferredRefresh = session;
    }
  }

  function bindOperation(session: ActiveSession, lock: BusyLock) {
    const { scope } = lock;
    const { writer } = session;
    const current = () => lock.owns() && isCurrent(session, writer);
    const verify = () => checkProjectLiveScope(scope);
    const refreshAfterRelease = () => { if (current()) deferredRefresh = session; };
    return {
      verify, scope,
      successorScope: () => writerScope(session, writer, session.writerLifetime.signal),
      isCurrent: current,
      release: lock.release,
      refreshAfterRelease,
      resize(request: ResizeOperation) {
        verify();
        return resize(session, lock, request);
      },
      async refresh(change?: ConfirmedSceneWrite, owner?: RefreshDelivery) {
        const delivery = owner && { ...studioProjectScope(scope, owner), expected: owner.expected };
        try {
          if (delivery) checkProjectLiveScope(delivery);
          if (current()) await refresh(session, writer, change, lock, delivery);
          if (delivery) checkProjectLiveScope(delivery);
        } catch (error) {
          refreshAfterRelease();
          throw error;
        } finally {
          if (change?.rebase && session.accepted !== change.head) await change.rebase.successor.release().catch(() => {});
        }
      },
      async awaitReadable(owner: ProjectLiveScope) {
        const delivery = studioProjectScope(scope, owner);
        checkProjectLiveScope(delivery);
        await awaitConfirmedRead(session, writer.head, delivery);
        checkProjectLiveScope(delivery);
      },
      async restoreCommitted(receipt: ProjectCommitReceipt, owner: ProjectLiveScope) {
        const route = studioProjectScope(scope, owner);
        checkProjectLiveScope(route);
        if (receipt.projectId !== writer.head.id || !receipt.after) throw changedProject();
        const next = await loadOpenedProject(receipt.projectId, route, view?.project.document, writer.head);
        try {
          checkProjectLiveScope(route);
          if (!sameProjectExpected(next.head, receipt.after)) throw projectConflict(next.head);
          // Authenticated recovery may have no retained overlay. Install the receipt's exact head,
          // then wait on this particular replacement writer under the same lock and Agent owner.
          installProject(session, view!.handle, next);
        } catch (error) {
          openedPins.get(next.history)?.close(error);
          refreshAfterRelease();
          throw error;
        }
        const restored = active!;
        const delivery = studioProjectScope(writerScope(restored, restored.writer, restored.writerLifetime.signal), owner);
        savedList(next.head);
        announceHead(next.head);
        await awaitConfirmedRead(restored, next.head, delivery);
        checkProjectLiveScope(delivery);
        if (!lock.owns() || restored.writer.head !== next.head) throw changedProject();
        return delivery;
      },
      async openTarget(id: string, verifyContext: () => void) {
        verify();
        return loadOpenedProject(id, studioProjectScope(scope, { signal: scope.signal, verifyCurrent: verifyContext }));
      },
      async commitEdit(stage: StageProjectEdit, policy?: ProjectSessionGesturePolicy) {
        verify();
        if (!policy) throw new Error("工程操作缺少已验证的写入权限。");
        requireConfirmed(session, writer, true);
        const drain = withGesture({ policy, route: scope }, () => stageEdit(writer, stage));
        if (drain) return assertCommitted(session, writer, verify, drain);
      },
      async commitInspection(inspection: InspectionSettings, policy?: ProjectSessionGesturePolicy) {
        verify();
        if (!policy) throw new Error("工程操作缺少已验证的写入权限。");
        requireConfirmed(session, writer, true);
        const drain = withGesture({ policy, route: scope }, () => stageInspection(writer, inspection));
        if (!drain) throw new Error("工程当前无法保存。");
        return assertCommitted(session, writer, verify, drain);
      },
    };
  }

  function bindSession(id: string, signal: AbortSignal) {
    const current = () => currentSession(id);
    const requireCurrent = () => {
      const session = current();
      if (!session) throw changedProject();
      return session;
    };
    let historyBinding: { head: ProjectHead; writer: Writer; preview: ReturnType<typeof confirmedHistoryAccess> } | undefined;
    return {
      id,
      signal,
      get writerSignal() { return current()?.writerLifetime.signal; },
      registerLivePolicy(policy: ProjectSessionPolicy) {
        const session = requireCurrent();
        return session.policy.register(policy, writerScope(session, session.writer, session.writerLifetime.signal));
      },
      isCurrent: () => Boolean(current()),
      acquireConfirmedRead: () => requireCurrent().reads.acquireConfirmedRead(),
      admitPublishedRead: () => requireCleanQueue(requireCurrent().writer),
      readProject: () => current() ? view?.project : undefined,
      readConfirmed(allowBusy = false) {
        const session = requireCurrent();
        return requireConfirmed(session, session.writer, allowBusy);
      },
      readHistory() {
        const session = current();
        if (!session) return;
        const { writer } = session;
        const { head, history } = writer;
        if (historyBinding?.writer !== writer || historyBinding.head !== head) {
          const scope = writerScope(session, writer, session.writerLifetime.signal);
          const verifyCurrent = () => {
            checkProjectLiveScope(scope);
            if (writer.head !== head || writer.state.winner !== undefined) throw changedProject();
          };
          const preview = confirmedHistoryAccess(head, history, {
            openReader(expected: ProjectHead, signal: AbortSignal) {
              if (!matchesSavedHead(expected, head)) throw changedProject();
              return openProjectStorageReader(head, studioProjectScope(scope, { signal, verifyCurrent }));
            },
            verifyCurrent,
          });
          historyBinding = { writer, head, preview };
        }
        return { head, history, preview: historyBinding.preview };
      },
      isReadable(project: Project) {
        return !busy && !dirty && view?.project === project && writerReadable(id, current()?.writer);
      },
      bindWriter() {
        const session = requireCurrent();
        const { writer } = session;
        return { isCurrent: () => isCurrent(session, writer), verify: () => verifyWriter(session, writer) };
      },
      beginOperation(label: string, options?: BusyOptions) {
        const session = requireCurrent();
        const lock = beginBusy(label, options);
        if (!lock) throw new Error("工程正在处理，请稍后重试。");
        return bindOperation(session, lock);
      },
      beginAssetMutation(label = "正在保存素材") {
        const session = current();
        if (!session) return;
        const lock = beginBusy(label, { saving: true });
        if (!lock) return;
        return {
          release: lock.release, scope: lock.scope,
          async changed(projectId: string, generation: number) {
            if (lock.owns()) await adoptAssetHead(session, lock, projectId, generation);
          },
        };
      },
      async refresh() {
        const session = current();
        if (session) await refresh(session, session.writer);
      },
      async awaitReadable(head: ProjectHead, delivery?: ProjectLiveScope) {
        await awaitConfirmedRead(requireCurrent(), head, delivery);
      },
      async awaitSettled() {
        const session = current();
        if (session) await awaitSettled(session);
      },
    };
  }

  async function openProject(id: string, signal?: AbortSignal, decoded?: SchematicDocument, route?: ProjectLiveScope) {
    const scope = sessionRoute(active, combinedSignal(signal));
    return loadOpenedProject(id, route ? studioProjectScope(scope, route) : scope, decoded);
  }

  async function persistNew(next: NewSessionProject, route: ProjectLiveScope): Promise<OpenProject> {
    if (!busyLock) throw new Error("新工程必须在工程库操作中创建。");
    const scope = studioProjectScope(busyLock.scope, route);
    const head = await createSessionProject(next, scope);
    const opened = await loadOpenedProject(head.id, scope);
    savedList(opened.head);
    return opened;
  }

  function retrySave(handle: ProjectSessionHandle | undefined) {
    const session = currentSession(handle?.id);
    if (!session) return;
    const writer = session.writer;
    return run("正在重试保存", async () => {
      verifyWriter(session, writer);
      if (writer.state.winner === undefined) await ensureQueueReadEvidence(session);
      await writer.drain(true);
      await session.moves.retry();
    }, { saving: true, recovery: true });
  }

  function saveCopy(handle: ProjectSessionHandle | undefined, onCopy: (opened: OpenProject, opening?: OpenMeasurement) => void) {
    const session = currentSession(handle?.id);
    if (!session || session.writer.state.running) return;
    const { writer, pins, policy } = session;
    return run("正在保存副本", async route => {
      if (session.moves.pending) throw new Error("请先处理待保存的历史移动，再另存为副本。");
      const opening = beginOpen("copy");
      const head = await copySessionProject(writer, pins, route);
      const next = await loadOpenedProject(head.id, route, view?.project.document, writer.head);
      checkProjectLiveScope(route);
      savedList(next.head);
      onCopy(next, opening);
    }, { saving: true, recovery: true });
  }

  function discardDrafts(handle: ProjectSessionHandle | undefined, onReload: (opened: OpenProject, opening?: OpenMeasurement,
    recovered?: ProjectSceneProjection) => void, onUnavailable: (id: string, rows: ProjectList, route: ProjectLiveScope) => Promise<void>) {
    const session = currentSession(handle?.id);
    if (!session) return;
    const writer = session.writer;
    const id = writer.head.id;
    return run("正在载入已保存工程", async route => {
      const { projects } = await listProjectStorage(route);
      const rows = projects.map(({ summary }) => summary);
      checkProjectLiveScope(route);
      if (!rows.some(row => row.id === id && !row.archived)) {
        await onUnavailable(id, rows, route);
        return;
      }
      const opening = beginOpen("discard", id);
      const opened = await loadOpenedProject(id, route);
      checkProjectLiveScope(route);
      let recovered: ProjectSceneProjection | undefined;
      if (pendingDrafts.length) {
        writer.overlay.discard();
        const restored = projectSceneProjection(writer.overlay, writer.head, view!.project.history, pendingDrafts);
        if (sameProjectScene(writer.head, opened.head)) recovered = projectSceneProjection(writer.overlay, opened.head, restored);
      }
      onReload(opened, opening, recovered);
    }, { recovery: true });
  }

  function initialize(onOpen: Activate) {
    return run("正在打开本机工程库", async route => {
      const activateStartup = (opened: OpenProject, opening?: OpenMeasurement, layer = opened.id === "starter" ? 2 : 0) =>
        onOpen(opened, layer, opening);
      const preferredId = lastProject();
      const opening = preferredId ? beginOpen("startup", preferredId) : undefined;
      const preferredLoad = new AbortController();
      const scope = studioProjectScope(route, { signal: preferredLoad.signal, verifyCurrent() {} });
      const preferred = preferredId ? loadOpenedProject(preferredId, scope).then(project => ({ project }), error => ({ error })) : undefined;
      try { await openStartup(route, preferred, preferredId, opening, preferredLoad, activateStartup); }
      finally { preferredLoad.abort(); }
    });
  }

  async function openStartup(route: ProjectLiveScope, preferred: Promise<{ project: OpenProject } | { error: unknown }> | undefined,
    preferredId: string | null, opening: OpenMeasurement | undefined, preferredLoad: AbortController,
    onOpen: (opened: OpenProject, opening?: OpenMeasurement, layer?: number) => void) {
    let catalog: Awaited<ReturnType<typeof listProjectStorage>>;
    try {
      catalog = await listProjectStorage(route);
    } catch (error) {
      checkProjectLiveScope(route);
      const result = await preferred;
      checkProjectLiveScope(route);
      if (!result || !("project" in result)) throw error;
      await verifyOpenedProjectHead(result.project.head, route);
      savedList(result.project.head);
      onOpen(result.project, opening);
      return;
    }
    checkProjectLiveScope(route);
    const rows = catalog.projects.map(({ summary }) => summary).sort((a, b) => b.updated - a.updated);
    updateProjectList(rows);
    for (const entry of catalog.readOnly) noteReadOnly?.(entry);
    const readOnly = new Set(catalog.readOnly.map(({ projectId }) => projectId));
    const candidates = rows.filter(row => !row.archived && !readOnly.has(row.id));
    const recent = candidates.find(({ id }) => id === preferredId);
    let openError: unknown;
    if (recent && preferred) {
      const result = await preferred;
      checkProjectLiveScope(route);
      if ("project" in result && result.project.generation >= recent.generation) {
        try {
          await verifyOpenedProjectHead(result.project.head, route);
          if (result.project.generation > recent.generation) savedList(result.project.head);
          onOpen(result.project, opening);
          return;
        } catch (error) { openError = error; }
      } else if ("error" in result && result.error instanceof ProjectStorageReadOnlyError) {
        noteReadOnly?.({ ...result.error.entry, summary: recent });
        readOnly.add(recent.id);
      }
    }
    preferredLoad.abort();
    // Retry the preferred key once after a stale read, before trying another project.
    for (const row of recent ? [recent, ...candidates.filter(row => row !== recent)] : candidates) {
      if (readOnly.has(row.id)) continue;
      const fallback = row === recent ? opening : beginOpen("startup", row.id);
      try {
        const next = await loadOpenedProject(row.id, route);
        checkProjectLiveScope(route);
        if (next.generation < row.generation) {
          openedPins.get(next.history)?.close();
          throw new Error("本机工程已更新，请重新打开工程库。");
        }
        if (next.generation > row.generation) savedList(next.head);
        onOpen(next, fallback);
        return;
      } catch (error) {
        checkProjectLiveScope(route);
        if (error instanceof ProjectStorageReadOnlyError) {
          noteReadOnly?.({ ...error.entry, summary: row });
          readOnly.add(row.id);
        } else openError ??= error;
      }
    }
    if (openError) throw openError;
    if (readOnly.size) return;
    const starterOpening = beginOpen("starter");
    const first = await persistNew({ kind: "cabin", id: rows.some(({ id }) => id === "starter") ? undefined : "starter",
      title: "云杉小屋", size: demoSize }, route);
    checkProjectLiveScope(route);
    onOpen(first, starterOpening, 2);
  }

  function refreshActive() {
    const session = active;
    if (!session) return;
    void refresh(session, session.writer).catch(failure => {
      if (isCurrent(session)) setError(message(failure));
    });
  }

  function subscribeWindow() {
    const lifetime = new AbortController();
    windowLifetime = lifetime;
    const channel = listenForProjectUpdates(projectEditUpdates, ({ data }) => {
      const writer = active?.writer;
      if (!writer || data?.projectId !== writer.head.id) return;
      // Broadcasts are notifications. Only the physical store may establish a winning head.
      refreshActive();
    });
    updates = channel;
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (!dirty && !busy?.saving) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("focus", refreshActive);
    window.addEventListener("beforeunload", preventLoss);
    return () => {
      window.removeEventListener("focus", refreshActive);
      window.removeEventListener("beforeunload", preventLoss);
      channel?.close();
      lifetime.abort();
      active?.lifetime.abort(changedProject());
      active = undefined;
      view = undefined;
      busy = undefined;
      busyLock = undefined;
      deferredRefresh = undefined;
      dirty = false;
      readable = undefined;
      updates = null;
      windowLifetime = undefined;
    };
  }

  return { subscribeWindow, actions: { activate, publishReadable, initialize, refreshActive, openProject, persistNew, savedList,
    announceHead, announceDeletion, readBlocked, recordEditRejection, run, edit, moveHistory, updateInspection,
    retrySave, saveCopy, discardDrafts } };
}

type ProjectSessionHandle = ReturnType<ReturnType<typeof createSession>["actions"]["activate"]>;

export function useProjectSession(updateProjectList: (next: SetStateAction<ProjectList>) => void, noteReadOnly?: (entry: ReadOnlyEntry) => void) {
  const [view, setView] = useState<SessionView>();
  const [queueState, setQueueState] = useState<ProjectQueueState>();
  const [busy, setBusy] = useState<Busy>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [session] = useState(() => createSession(setView, setQueueState, setBusy, setError, setNotice, updateProjectList, noteReadOnly));
  useEffect(session.subscribeWindow, [session]);
  const dirty = queueDirty(queueState);
  return { actions: session.actions, project: view?.project, handle: view?.handle, queueState, busy: busy?.label ?? "",
    saving: Boolean(busy?.saving), dirty, error, problem: error || queueState?.problem, setError, notice, setNotice };
}
