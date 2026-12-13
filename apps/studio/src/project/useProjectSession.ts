import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { SceneHistory, type SceneOverlay, type ScenePatch } from "../../../../packages/core/src/index.ts";
import { editError, EditOperationError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index.ts";
import type { InspectionSettings } from "../../../../packages/project-file/src/inspection.ts";
import { perf } from "../perf.ts";
import { afterStage } from "../projectPersistenceDraft.ts";
import { ProjectEditQueue, projectEditUpdates, type ProjectQueueState } from "../projectEditQueue.ts";
import { projectHeadToken, type ProjectHead } from "../projectPersistenceProtocol.ts";
import { projectSceneProjection, type ProjectSceneProjection } from "../projectSceneProjection.ts";
import { commitProjectResize, type ProjectResizeRequest } from "../projectResizeStorage.ts";
import { sameProjectSize } from "../projectSize.ts";
import { sameProjectScene } from "../projectWriteSet.ts";
import { documentMetadataOnly, readBlueprint } from "../projectFiles.ts";
import { cabin, demoSize } from "../scene.ts";
import { confirmProjectPatch, copyConfirmedProject, copyProject, createProject, listProjects, loadProjectScene, readProjectHead,
  type ConfirmedSceneWrite, type ProjectRecord } from "../storage.ts";
import type { WorkflowRunRead } from "../workflow/workflowBoardState.ts";
import { ConfirmedReadPublication, matchesConfirmedHead, reachesConfirmedHead, type ReadableHead } from "./confirmedRead.ts";
import { beginEdit, beginOpen, bindEditMeasurement, editMeasurement, measureEditRejection, measureFeedback,
  measureOpening, type EditMeasurement, type OpenMeasurement } from "./sessionPerformance.ts";

export type Project = Readonly<Pick<ProjectRecord, "expandable" | "id" | "title" | "size" | "source" | "generation" |
  "origin" | "archived" | "sourceFormat" | "inspection" | "programState" | "workflowMode"> & {
  history: ProjectSceneProjection;
  document?: SchematicDocument;
}>;
export type OpenProject = Omit<Project, "history"> & { history: SceneHistory; head: ProjectHead };
type NewProject = Omit<OpenProject, "head">;
export type ProjectList = Pick<ProjectRecord, "expandable" | "id" | "title" | "updated" | "generation" | "archived">[];
export type StageProjectEdit = (history: Pick<SceneOverlay, "stageEdit" | "stageMove" | "stageRetitle" | "version" | "latestVersion">, currentTitle?: string) => ScenePatch | undefined;
type Activate = (opened: OpenProject, layer?: number, opening?: OpenMeasurement, recovered?: ProjectSceneProjection) => void;
type Writer = ProjectEditQueue<EditMeasurement>;
type BusyOptions = { saving?: boolean; recovery?: boolean };
type SessionLifetime = { id: string; lifetime: AbortController };
type ActiveSession = SessionLifetime & { writer: Writer; reads: ConfirmedReadPublication };
type SessionView = { project: Project; handle: ProjectSessionHandle };
type Busy = { label: string; saving?: boolean };
type BusyLock = { owns: () => boolean; release: () => void };
type ProjectAttachments = Pick<Project, "source" | "document" | "inspection" | "programState">;
type ResizeOperation = Pick<ProjectResizeRequest, "target" | "readScope" | "verifyCurrent" | "origin">;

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

async function loadOpenedProject(id: string, signal?: AbortSignal, decoded?: SchematicDocument): Promise<OpenProject> {
  const { record, head, history } = await loadProjectScene(id);
  signal?.throwIfAborted();
  if (record.archived) throw new Error("请恢复这个工程后再打开。");
  const document = decoded ?? (record.source ? await readBlueprint(record.sourceFormat ?? "schem", record.source, signal) : undefined);
  signal?.throwIfAborted();
  return { ...record, history, head, document: document && documentMetadataOnly(document) };
}

function sceneHead(head: ProjectHead) {
  return { projectId: head.id, generation: head.generation, revision: head.revision };
}

function sameProjectSource(a: ProjectHead, b: ProjectHead) {
  return a.sourceId === b.sourceId && a.summary.sourceFormat === b.summary.sourceFormat;
}

function knownAttachments(previous: ProjectHead, next: ProjectHead, programs?: Project["programState"]) {
  return sameProjectSource(previous, next) && previous.inspectionId === next.inspectionId &&
    (previous.programStateId === next.programStateId || programs !== undefined);
}

function adoptPatch(writer: Writer, change: ConfirmedSceneWrite, head = change.head, predecessor = writer.head) {
  return confirmProjectPatch({ history: writer.history, head: predecessor }, change) && writer.adopt(head);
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
  updateProjectList: (next: SetStateAction<ProjectList>) => void) {
  let active: ActiveSession | undefined;
  let view: SessionView | undefined;
  let busy: Busy | undefined;
  let busyVersion = 0;
  let deferredRefresh: SessionLifetime | undefined;
  let dirty = false;
  let pendingDrafts: ScenePatch[] = [];
  let readable: ReadableHead | undefined;
  const readWaiters = new Set<() => void>();
  let updates: BroadcastChannel | null = null;
  let windowLifetime: AbortController | undefined;

  function currentSession(id?: string) {
    if (active?.id === id && !active?.lifetime.signal.aborted) return active;
  }

  function isCurrent(session: SessionLifetime, writer = active?.writer) {
    return writer !== undefined && currentSession(session.id)?.writer === writer;
  }

  function verifyWriter(session: ActiveSession, writer: Writer) {
    if (!isCurrent(session, writer)) throw changedProject();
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
    busy = owner;
    busyVersion++;
    setBusy(owner);
    return {
      owns: () => busy === owner,
      release() {
        if (busy !== owner) return;
        busy = undefined;
        setBusy(undefined);
        const deferred = deferredRefresh;
        deferredRefresh = undefined;
        if (deferred && isCurrent(deferred)) refreshActive();
      },
    };
  }

  async function run(label: string, work: () => Promise<void>, options: BusyOptions = {}) {
    const lock = beginBusy(label, options);
    if (!lock) return;
    const lifetime = windowLifetime;
    if (!dirty || options.recovery) setError("");
    setNotice("");
    try { await work(); }
    catch (failure) { if (lifetime === windowLifetime) setError(message(failure)); }
    finally { lock.release(); }
  }

  function readBlocked() {
    return { busy: Boolean(busy), dirty, edit: active?.writer.blocked };
  }

  function recordEditRejection(action: string, source: string, input?: EditMeasurement) {
    const reason = busy ? "busy" : active?.writer.blocked ?? "disabled";
    if (reason === "overflow") setError("保存队列已满。请等候几步保存完成后继续编辑。");
    measureEditRejection(view?.project, action, source, reason, input);
  }

  function syncQueueState(writer: Writer) {
    const state = writer.state;
    revokeConflict(state);
    dirty = queueDirty(state);
    setQueueState(state);
  }

  function revokeConflict(state: ProjectQueueState) {
    if (state.winner !== undefined) active?.reads.revoke();
  }

  function revokeDeleted(projectId: string) {
    if (active?.writer.head.id === projectId) active.reads.revoke();
  }

  function saveState() {
    const state = active?.writer.state;
    if (state?.problem) return "dirty";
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

  function confirmedPublication(session: SessionLifetime, head: ProjectHead, history: SceneHistory,
    records: Project["programState"], sameScene: boolean) {
    if (active?.id === session.id) return active.reads.load(head, history, records, sameScene);
    return new ConfirmedReadPublication(session.id, head, history, records, () => isCurrent(session), saveState);
  }

  function installProject(session: SessionLifetime, handle: ProjectSessionHandle, { head, history, ...record }: OpenProject,
    recovered?: ProjectSceneProjection) {
    const previous = view?.project;
    const previousWriter = active?.writer;
    const sameScene = previousWriter?.head.id === head.id &&
      !previousWriter.pending && sameProjectScene(previousWriter.head, head);
    const writer: Writer = new ProjectEditQueue(head, history, {
      current: () => isCurrent(session, writer),
      changed: () => syncQueueState(writer),
      sending: step => {
        if (perf && step.measurement) perf.mark("persistStart", { ...step.measurement, opId: step.opId });
      },
      confirmed: (step, receipt, replayed) => {
        if (step.patch) pendingDrafts.shift();
        const current = view!.project;
        reads.accept(writer.head, history, current.programState, step.patch);
        const projection = projectSceneProjection(writer.overlay, writer.head, current.history);
        bindEditMeasurement(projection, editMeasurement(current.history));
        publishProject(handle, { ...current, generation: writer.generation, history: projection });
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
    });
    const reads = confirmedPublication(session, head, history, record.programState, sameScene);
    active = { ...session, writer, reads };
    pendingDrafts = [];
    syncQueueState(writer);
    const next = { ...record, history: recovered ?? projectSceneProjection(writer.overlay, head, previous?.history, undefined, !sameScene) };
    publishProject(handle, next);
    return next;
  }

  function activate(opened: OpenProject, opening?: OpenMeasurement, recovered?: ProjectSceneProjection) {
    // Abort old readers synchronously, even when the next project has the same ID and head.
    active?.lifetime.abort(changedProject());
    readable = undefined;
    const id = crypto.randomUUID();
    const lifetime = new AbortController();
    const handle = bindSession(id, lifetime.signal);
    selectProject(opened.id);
    const next = installProject({ id, lifetime }, handle, opened, recovered);
    measureOpening(next, opening);
    return handle;
  }

  function awaitConfirmedRead(session: SessionLifetime, head: ProjectHead) {
    if (currentSession(session.id)?.writer.head.id !== head.id) return Promise.reject(changedProject());
    const { signal } = session.lifetime;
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
        if (!writer) abort();
        else if (!writer.pending && writerReadable(session.id, writer) &&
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
    readable = !writer.pending && matchesConfirmedHead(rendered, handle.id, sceneHead(writer.head)) ? rendered : undefined;
    const snapshot = active.reads.present(Boolean(readable), workflow);
    for (const check of readWaiters) check();
    return snapshot;
  }

  async function awaitSettled(session: SessionLifetime) {
    const writer = currentSession(session.id)?.writer;
    if (writer && !writer.pending) await awaitConfirmedRead(session, writer.head);
  }

  function adoptChange(session: ActiveSession, writer: Writer, change: ConfirmedSceneWrite, programState?: ProjectRecord["programState"]) {
    if (!isCurrent(session, writer) || writer.head.id !== change.head.id || writerSaving(writer)) return false;
    if (writer.head.generation >= change.head.generation) return true;
    if (!knownAttachments(writer.head, change.head, programState) || !adoptPatch(writer, change)) return false;
    publishAdoptedHead(writer, change.patch, programState && { programState });
    return true;
  }

  function adoptRebasedChange(session: ActiveSession, writer: Writer, change: ConfirmedSceneWrite, opened?: OpenProject) {
    const { before, after, projectId } = change.receipt;
    const current = writer.head;
    if (writerSaving(writer) || projectId !== current.id ||
        !before || before.generation <= current.generation || !sameProjectScene(current, before) ||
        after?.generation !== before.generation + 1 || after.generation !== change.head.generation ||
        !sameProjectScene(after, change.head)) return false;

    const head = opened && opened.generation >= change.head.generation && sameProjectScene(opened.head, change.head) ?
      opened.head : change.head;
    const previous = view!.project;
    const sources: { head: ProjectHead; data: ProjectAttachments }[] = [{ head: current, data: previous }];
    if (opened) sources.push({ head: opened.head, data: opened });
    const source = sources.find(item => sameProjectSource(item.head, head))?.data;
    const inspection = sources.find(item => item.head.inspectionId === head.inspectionId)?.data;
    const programs = sources.find(item => item.head.programStateId === head.programStateId)?.data;
    if ([[head.sourceId, source], [head.inspectionId, inspection], [head.programStateId, programs]].some(([id, data]) => id && !data)) return false;

    // A metadata rebase only changes the generation of the receipt's predecessor.
    const predecessor = { ...current, generation: before.generation };
    if (!adoptPatch(writer, change, head, predecessor)) return false;
    publishAdoptedHead(writer, change.patch, {
      source: source?.source, document: source?.document, inspection: inspection?.inspection, programState: programs?.programState,
    });
    // A newer scene can be loaded after this command has finished with its published receipt.
    if (opened?.head !== head) deferredRefresh = session;
    return true;
  }

  function publishAdoptedHead(writer: Writer, patch?: ScenePatch, attachments?: ProjectAttachments, announce: typeof announceHead | null = announceHead) {
    const { project: previous, handle } = view!;
    const { head } = writer;
    const { summary, generation } = head;
    const { size } = summary;
    const sameSize = sameProjectSize(size, previous.size);
    const next = { ...previous, ...summary, size: sameSize ? previous.size : size, generation, ...attachments,
      history: projectSceneProjection(writer.overlay, head, previous.history, patch) };
    active!.reads.accept(head, writer.history, next.programState, patch);
    announce?.(head);
    savedList(head);
    syncQueueState(writer);
    publishProject(handle, next);
  }

  function adoptRefreshedDimensions(writer: Writer, next: OpenProject) {
    const { head, document, source, inspection, programState } = next;
    const previous = writer.head;
    if (sameProjectSize(previous.summary.size, head.summary.size) || !sameProjectScene(previous, head) ||
        previous.cursor !== head.cursor || previous.blockRevision !== head.blockRevision ||
        previous.latestEditId !== head.latestEditId || !writer.adopt(head)) return false;
    publishAdoptedHead(writer, undefined, { document, source, inspection, programState }, null);
    return true;
  }

  function publishRefreshedProject(session: ActiveSession, writer: Writer, next: OpenProject, change?: ConfirmedSceneWrite, lock?: BusyLock) {
    if (change && lock && adoptRebasedChange(session, writer, change, next)) return awaitConfirmedRead(session, change.head);
    if (!change && !lock && adoptRefreshedDimensions(writer, next)) return awaitConfirmedRead(session, next.head);
    installProject(session, view!.handle, next);
    savedList(next.head);
    if (lock) announceHead(next.head);
    return awaitConfirmedRead(session, next.head);
  }

  async function refresh(session: ActiveSession, writer: Writer, change?: ConfirmedSceneWrite, lock?: BusyLock) {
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
    if (change && (adoptChange(session, writer, change) || lock && adoptRebasedChange(session, writer, change))) {
      await awaitConfirmedRead(session, change.head);
      return;
    }
    const { id: projectId } = writer.head;
    let next: OpenProject;
    try {
      const head = await readProjectHead(projectId);
      if (!currentWriter()) return;
      if (head && head.generation <= writer.head.generation) return awaitSettled(session);
      if (writer.unconfirmed || !head || head.summary.archived) {
        writer.conflict(head ? projectHeadToken(head) : null);
        return;
      }
      next = await loadOpenedProject(projectId, session.lifetime.signal,
        !change && sameProjectSource(head, writer.head) ? view?.project.document : undefined);
    } catch (error) {
      if (currentWriter()) throw error;
      return;
    }
    if (!canRefresh()) return;
    if (!isCurrent(session, writer) || next.generation <= writer.head.generation) {
      await awaitSettled(session);
      return;
    }
    if (writer.unconfirmed) {
      writer.conflict(projectHeadToken(next.head));
      return;
    }
    return publishRefreshedProject(session, writer, next, change, lock);
  }

  async function adoptAssetHead(session: ActiveSession, lock: BusyLock, id: string, generation: number) {
    const { writer } = session;
    const head = await readProjectHead(id);
    if (!lock.owns() || !isCurrent(session, writer)) return;
    if (writer.head.id !== id) {
      if (head) { savedList(head); announceHead(head); }
      return;
    }
    if (head?.generation !== generation || !sameProjectScene(head, writer.head) || !knownAttachments(writer.head, head) || !writer.adopt(head)) {
      await refresh(session, writer, undefined, lock);
      return;
    }
    publishAdoptedHead(writer);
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

  function stageEdit(writer: Writer, stage: StageProjectEdit, title?: string, measurement?: EditMeasurement) {
    const nextTitle = title ?? view!.project.title;
    return afterStage(writer.stage(stage, nextTitle, measurement), patch => {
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

  function stageInspection(writer: Writer, inspection: InspectionSettings) {
    return afterStage(writer.stageInspection(inspection), accepted => {
      if (!accepted) return;
      const { project: previous, handle } = view!;
      return showQueuedEdit(writer, handle, () => ({ ...previous, inspection, generation: writer.generation }));
    });
  }

  function editableWriter(handle?: ProjectSessionHandle) {
    if (!busy && handle?.isCurrent()) return active?.writer;
  }

  async function withEditableWriter(handle: ProjectSessionHandle | undefined, action: string, started: EditMeasurement | undefined,
    apply: (writer: Writer) => void | Promise<void>) {
    const writer = editableWriter(handle);
    if (!writer || writer.blocked) {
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

  function moveHistory(handle: ProjectSessionHandle | undefined, action: string, destination: (cursor: number, latest: number) => number) {
    return edit(handle, action, history => history.stageMove(destination(history.version, history.latestVersion)));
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
    const source = scene.head.sourceId && project.document ? { id: scene.head.sourceId, size: project.document.size } : undefined;
    const stillPredecessor = () => lock.owns() && isCurrent(session, writer) &&
      writer.head === scene.head && !writer.pending && !writer.state.running && !writer.state.problem;
    function verifyCurrent() {
      if (!lock.owns() || !isCurrent(session, writer)) throw changedProject();
      if (!stillPredecessor()) throw editError("stale_guards", "工程已更新，请重新打开尺寸调整。");
      request.verifyCurrent();
    }

    let publicationNeeded = false;
    try {
      const result = await commitProjectResize({ ...request, scene, query: project.history.query, source, verifyCurrent });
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
    const current = () => lock.owns() && isCurrent(session);
    function verify() {
      if (!isCurrent(session)) throw changedProject();
      if (!lock.owns()) throw new Error("工程操作已结束。");
    }
    return {
      verify,
      isCurrent: current,
      release: lock.release,
      resize(request: ResizeOperation) {
        verify();
        return resize(session, lock, request);
      },
      async refresh(change?: ConfirmedSceneWrite) {
        if (current()) await refresh(session, active!.writer, change, lock);
      },
      adoptProgram(change: ConfirmedSceneWrite, state: ProjectRecord["programState"]) {
        if (current()) adoptChange(session, active!.writer, change, state);
      },
      async openTarget(id: string, verifyContext: () => void) {
        verify();
        const next = await loadOpenedProject(id, session.lifetime.signal);
        const saved = await readProjectHead(id);
        if (saved?.generation !== next.head.generation || saved.summary.archived) {
          throw new Error("目标工程已更改，请重新打开。");
        }
        verify();
        verifyContext();
        return next;
      },
      async commitEdit(stage: StageProjectEdit) {
        verify();
        const writer = active!.writer;
        requireConfirmed(session, writer, true);
        const drain = stageEdit(writer, stage);
        if (drain) return assertCommitted(session, writer, verify, drain);
      },
      async commitInspection(inspection: InspectionSettings) {
        verify();
        const writer = active!.writer;
        requireConfirmed(session, writer, true);
        const drain = stageInspection(writer, inspection);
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
    return {
      id,
      signal,
      isCurrent: () => Boolean(current()),
      acquireConfirmedRead: () => requireCurrent().reads.acquireConfirmedRead(),
      admitPublishedRead: () => requireCleanQueue(requireCurrent().writer),
      readProject: () => current() ? view?.project : undefined,
      readConfirmed(allowBusy = false) {
        const session = requireCurrent();
        return requireConfirmed(session, session.writer, allowBusy);
      },
      readHistory() {
        const writer = current()?.writer;
        if (writer) return confirmedScene(writer);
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
          release: lock.release,
          async changed(projectId: string, generation: number) {
            if (lock.owns()) await adoptAssetHead(session, lock, projectId, generation);
          },
        };
      },
      async refresh() {
        const session = current();
        if (session) await refresh(session, session.writer);
      },
      async awaitReadable(head: ProjectHead) {
        await awaitConfirmedRead(requireCurrent(), head);
      },
      async awaitSettled() {
        const session = current();
        if (session) await awaitSettled(session);
      },
    };
  }

  async function openProject(id: string, signal?: AbortSignal, decoded?: SchematicDocument) {
    const session = active;
    const lifetime = session?.lifetime.signal ?? windowLifetime?.signal;
    const cancel = combinedSignal(lifetime, signal);
    const opened = await loadOpenedProject(id, cancel, decoded);
    if (session?.id !== active?.id) throw changedProject();
    return opened;
  }

  async function persistNew(next: NewProject): Promise<OpenProject> {
    const session = active;
    const signal = windowLifetime?.signal;
    const { history, document, ...record } = next;
    const { generation } = await createProject({ ...record, snapshot: history.exportSnapshot(), updated: Date.now() });
    const head = await readProjectHead(next.id);
    signal?.throwIfAborted();
    if (session?.id !== active?.id) throw changedProject();
    if (!head) throw new Error("新工程未能打开。");
    savedList(head);
    if (head.generation !== generation) return openProject(next.id);
    return { ...record, history, head, generation, document };
  }

  function retrySave(handle: ProjectSessionHandle | undefined) {
    const session = currentSession(handle?.id);
    if (!session) return;
    const writer = session.writer;
    return run("正在重试保存", async () => {
      verifyWriter(session, writer);
      await writer.drain(true);
    }, { saving: true, recovery: true });
  }

  function saveCopy(handle: ProjectSessionHandle | undefined, onCopy: (opened: OpenProject, opening?: OpenMeasurement) => void) {
    const session = currentSession(handle?.id);
    if (!session || session.writer.state.running) return;
    const writer = session.writer;
    const { history: _history, document, ...metadata } = view!.project;
    return run("正在保存副本", async () => {
      const opening = beginOpen("copy");
      let next: OpenProject;
      if (writer.pending) {
        const record = await copyProject({ ...metadata, snapshot: writer.overlay.exportSnapshot(),
          blockRevision: writer.overlay.blockRevision, updated: Date.now() }, { draft: true });
        verifyWriter(session, writer);
        next = await loadOpenedProject(record.id, session.lifetime.signal, document);
      } else {
        const head = await copyConfirmedProject(writer.head);
        const programState = metadata.programState?.map(record => "receipt" in record ? { marker: record.marker, recipe: record.recipe } : record);
        next = { ...metadata, ...head.summary, document, id: head.id, generation: head.generation, history: writer.history, head, programState };
      }
      verifyWriter(session, writer);
      writer.overlay.discard();
      savedList(next.head);
      onCopy(next, opening);
    }, { saving: true, recovery: true });
  }

  function discardDrafts(handle: ProjectSessionHandle | undefined, onReload: (opened: OpenProject, opening?: OpenMeasurement,
    recovered?: ProjectSceneProjection) => void, onUnavailable: (id: string, rows: ProjectList) => Promise<void>) {
    const session = currentSession(handle?.id);
    if (!session) return;
    const writer = session.writer;
    const id = writer.head.id;
    return run("正在载入已保存工程", async () => {
      const rows = await listProjects();
      verifyWriter(session, writer);
      if (!rows.some(row => row.id === id && !row.archived)) {
        await onUnavailable(id, rows);
        writer.overlay.discard();
        return;
      }
      const opening = beginOpen("discard", id);
      const opened = await loadOpenedProject(id, session.lifetime.signal);
      verifyWriter(session, writer);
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
    return run("正在打开本机工程库", async () => {
      const lifetime = windowLifetime;
      const session = active;
      const isLive = () => lifetime?.signal.aborted === false && active?.id === session?.id;
      const activateStartup = (opened: OpenProject, opening?: OpenMeasurement) => onOpen(opened, opened.id === "starter" ? 2 : 0, opening);
      const preferredId = lastProject();
      const opening = preferredId ? beginOpen("startup", preferredId) : undefined;
      // The list can rule out the speculative read before the read finishes.
      const preferredLoad = new AbortController();
      const signal = combinedSignal(lifetime?.signal, preferredLoad.signal);
      const preferred = preferredId ? loadOpenedProject(preferredId, signal).then(project => ({ project }), error => ({ error })) : undefined;
      let rows: ProjectList;
      try {
        rows = (await listProjects()).sort((a, b) => b.updated - a.updated);
      } catch (error) {
        if (!isLive()) { preferredLoad.abort(); return; }
        const result = await preferred;
        if (!isLive()) return;
        if (!result || !("project" in result)) throw error;
        savedList(result.project.head);
        activateStartup(result.project, opening);
        return;
      }
      if (!isLive()) { preferredLoad.abort(); return; }
      updateProjectList(rows);
      const available = rows.filter(row => !row.archived);
      const recent = available.find(({ id }) => id === preferredId);
      if (!recent) preferredLoad.abort();
      let openError: unknown;
      let candidates = available;
      if (recent && preferred) {
        const result = await preferred;
        if (!isLive()) return;
        if ("project" in result && result.project.generation >= recent.generation) {
          if (result.project.generation > recent.generation) savedList(result.project.head);
          activateStartup(result.project, opening);
          return;
        }
        // Retry a superseded preferred snapshot before moving on to other projects.
        const others = available.filter(row => row !== recent);
        if ("project" in result) candidates = [recent, ...others];
        else {
          openError = result.error;
          candidates = others;
        }
      }
      for (const row of candidates) {
        const fallback = row === recent ? opening : beginOpen("startup", row.id);
        try {
          const next = await loadOpenedProject(row.id, lifetime?.signal);
          if (!isLive()) return;
          if (next.generation < row.generation) throw new Error("本机工程已更新，请重新打开工程库。");
          if (next.generation > row.generation) savedList(next.head);
          activateStartup(next, fallback);
          return;
        } catch (error) {
          if (!isLive()) return;
          openError ??= error;
        }
      }
      if (available.length) throw openError ?? new Error("本机工程暂时无法打开。");
      const starterOpening = beginOpen("starter");
      const first = await persistNew({ id: rows.some(({ id }) => id === "starter") ? crypto.randomUUID() : "starter",
        title: "云杉小屋", size: demoSize, generation: 0, history: new SceneHistory(cabin()) });
      if (isLive()) onOpen(first, 2, starterOpening);
    });
  }

  function refreshActive() {
    const session = active;
    if (!session) return;
    void refresh(session, session.writer).catch(failure => {
      if (isCurrent(session)) setError(message(failure));
    });
  }

  function receiveHead(writer: Writer, winner: ProjectQueueState["winner"]) {
    if (winner && winner.generation <= writer.head.generation) return;
    if (winner === null || writer.unconfirmed && winner !== undefined) writer.conflict(winner);
    else refreshActive();
  }

  function subscribeWindow() {
    const lifetime = new AbortController();
    windowLifetime = lifetime;
    const channel = listenForProjectUpdates(projectEditUpdates, ({ data }) => {
      const writer = active?.writer;
      if (!writer || data?.projectId !== writer.head.id) return;
      receiveHead(writer, data.head);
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
      deferredRefresh = undefined;
      dirty = false;
      readable = undefined;
      updates = null;
      windowLifetime = undefined;
    };
  }

  return { subscribeWindow, actions: { activate, publishReadable, initialize, openProject, persistNew, savedList,
    announceHead, announceDeletion, readBlocked, recordEditRejection, run, edit, moveHistory, updateInspection,
    retrySave, saveCopy, discardDrafts } };
}

type ProjectSessionHandle = ReturnType<ReturnType<typeof createSession>["actions"]["activate"]>;

export function useProjectSession(updateProjectList: (next: SetStateAction<ProjectList>) => void) {
  const [view, setView] = useState<SessionView>();
  const [queueState, setQueueState] = useState<ProjectQueueState>();
  const [busy, setBusy] = useState<Busy>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [session] = useState(() => createSession(setView, setQueueState, setBusy, setError, setNotice, updateProjectList));
  useEffect(session.subscribeWindow, [session]);
  const dirty = queueDirty(queueState);
  return { actions: session.actions, project: view?.project, handle: view?.handle, queueState, busy: busy?.label ?? "",
    saving: Boolean(busy?.saving), dirty, error, problem: error || queueState?.problem, setError, notice, setNotice };
}
