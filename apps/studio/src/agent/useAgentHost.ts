import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { equalWriteMask } from "../sceneReadGeometry.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import { buildProjectBounds } from "../../../../packages/agent-tools/src/build-edit.ts";
import { awaitCapture, captureSignal } from "../agentCapture.ts";
import type { AgentEffectScope } from "../agentOperations.ts";
import { applyUnitScope } from "../agentUnitBinding.ts";
import type { OpenProject } from "../project/useProjectSession.ts";
import { isIdentifier, type ProjectHead } from "../projectStore/records.ts";
import { checkProjectLiveScope, type ProjectLiveScope } from "../projectStore/scope.ts";
import { matchesSavedHead } from "../projectWriteSet.ts";
import { activeSite } from "../site/session.ts";
import type { UnitActivation } from "../site/unitTransition.ts";
import type { SiteStore } from "../../../../packages/masterplan/src/siteStore.ts";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { ConfirmedReadSnapshot } from "../project/confirmedRead.ts";
import type { Project } from "../project/useProjectSession";
import type { BuildScopeChange } from "../buildContext";
import type { WorkflowStageIntents } from "../workflow/useWorkflowStage";
import { applyViewClip } from "@voxel/workflow-kernel/buildInspection";
import type { AgentConnectionsProps, RelayHandoff, RouteTools } from "./router/types";
import { buildSnapshot, buildView, type LiveBuildContext, type AgentEditor, type EditorState } from "./buildSnapshot";
import { bindAgentBuild, requireAgentSession, useAgentScope, type AgentBuildBinding, type SessionHandle } from "./useAgentScope";
import { requireUnitInbox, useAgentInbox } from "./useAgentInbox";
import type { useAgentMaterials } from "./useAgentMaterials";
import { applyCandidate } from "./commands/apply";
import { decorateInboxResult, finishCollaboration, loadBuildRequest, loadOlderBuildRequests, openInboxPublish,
  runInboxCommand, submitBuildRequest } from "./commands/inbox";
import { runNavigationCommand } from "./commands/navigation";
import { prepareAgentScene, prepareAgentViewport, readAgentView, runProjectCommand, type AgentProjectEffects } from "./commands/project";
import { runStructureCommand, type AgentPanels } from "./commands/structure";

export const relayPreferenceKey = "archivox:local-mcp:v1";

export function reconcileRelayPreference(handoff: RelayHandoff) {
  handoff.localPreference ??= "enabled";
  if (handoff.storageFailed) return;
  try {
    const paused = localStorage.getItem(relayPreferenceKey) === "false";
    if (paused) handoff.localPreference = "paused";
    else if (handoff.localPreference === "paused") handoff.localPreference = "resume-required";
  } catch { /* Keep the preference already known to this window. */ }
}

export function saveRelayPreference(handoff: RelayHandoff, enabled: boolean) {
  handoff.localPreference = enabled ? "enabled" : "paused";
  try {
    localStorage.setItem(relayPreferenceKey, JSON.stringify(enabled));
    handoff.storageFailed = false;
  } catch {
    handoff.storageFailed = true;
  }
}

export function observeRelayPreference(handoff: RelayHandoff) {
  function publish(previous: RelayHandoff["localPreference"]) {
    if (previous !== handoff.localPreference) handoff.onPreferenceChange?.();
  }

  function syncSaved() {
    const previous = handoff.localPreference;
    reconcileRelayPreference(handoff);
    publish(previous);
  }

  function syncStorage(event: StorageEvent) {
    if (event.key !== relayPreferenceKey && event.key !== null) return;
    try {
      if (event.storageArea && event.storageArea !== localStorage) return;
    } catch { return; }
    const previous = handoff.localPreference;
    if (event.newValue === "false") handoff.localPreference = "paused";
    else if (previous === "paused" || event.oldValue === "false") handoff.localPreference = "resume-required";
    publish(previous);
  }

  window.addEventListener("storage", syncStorage);
  window.addEventListener("pageshow", syncSaved);
  syncSaved();
  return () => {
    window.removeEventListener("storage", syncStorage);
    window.removeEventListener("pageshow", syncSaved);
  };
}

type AgentMaterials = ReturnType<typeof useAgentMaterials>;
type AgentModel = Omit<AgentConnectionsProps["model"], "providerDraft">;
type AgentHostOptions = {
  project?: Project;
  handle?: SessionHandle;
  editor: AgentEditor & Pick<EditorState, "livePolicy">;
  materials: AgentMaterials;
  panels: AgentPanels;
  projectEffects: AgentProjectEffects;
  projectActionsLocked: () => boolean;
};

function connectionModel(buildContext: LiveBuildContext, editor: AgentEditor, catalog: AgentMaterials["catalog"]) {
  const { selected, agentRange, rangeKey } = editor.selection;
  const { mode, layer, filter, structureView } = editor.view;
  const { hidden, isolated, id, selected: part } = editor.parts;
  const { size, revision, contextRevision } = buildContext;
  const planSection = { min: { x: 0, y: layer, z: 0 }, max: { x: size.width - 1, y: layer, z: size.length - 1 } };
  return {
    buildContext,
    selectionName: agentRange ? part?.name ?? "当前选区" : undefined,
    selectionKey: rangeKey,
    scopeKey: revision + ":" + contextRevision + ":" + rangeKey,
    componentView: { hidden, isolated, selected: id },
    materialScene: { catalog, maxLayer: mode === "plan" ? layer : null,
      filter: mode === "plan" ? applyViewClip(filter, planSection) : filter },
    markedPosition: selected ? { ...selected, y: layer } : undefined,
    showAgentPreview: structureView.showPreview,
  } satisfies AgentModel;
}

export type SiteUnitWriter = {
  route: AgentEffectScope;
  readHead(): ProjectHead;
  preflight(store: SiteStore, unitId: string, head: ProjectHead): void;
  activate(opened: OpenProject | undefined, transfer: (id: string) => void): SessionHandle;
  confirm(handle: SessionHandle, activation: UnitActivation, verifyConnection: () => void): Promise<ProjectLiveScope & {
    value: ReturnType<ReturnType<typeof useAgentScope>["acquireConfirmedRead"]>["model"]["buildContext"];
    scopeId?: string;
  }>;
};

function awaitUnitPresentation(signal: AbortSignal, subscribe: (check: () => void) => () => void, ready: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const stop = () => { cleanup(); reject(signal.reason); };
    const check = () => { if (ready()) { cleanup(); resolve(); } };
    const unsubscribe = subscribe(check);
    const cleanup = () => { unsubscribe(); signal.removeEventListener("abort", stop); };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    else check();
  });
}

async function withAgentWriter<T>(build: AgentBuildBinding, signal: AbortSignal | undefined,
  use: (route: AgentEffectScope, head: () => ProjectHead) => Promise<T>) {
  signal?.throwIfAborted();
  const head = build.readBuild().projectScene.head;
  const lock = build.handle.beginOperation("正在处理 Agent 操作", { saving: true });
  function readHead() {
    lock.verify();
    build.verify();
    const live = build.handle.readConfirmed(true).head;
    if (live !== head) throw new Error("工程已更改，请重新读取。");
    return live;
  }
  try {
    readHead();
    signal?.throwIfAborted();
    // Only the effect that owns this lock can read through its busy state.
    return await use({ ...lock.scope, readBuild() {
      signal?.throwIfAborted();
      readHead();
      return build.readBuild(true);
    } }, readHead);
  } finally {
    lock.release();
  }
}

type UnitPresentation = Pick<ReturnType<typeof useAgentScope>, "acquireConfirmedRead" | "presented" | "subscribe">;
type UnitInbox = Pick<ReturnType<typeof useAgentInbox>, "read" | "ready">;
type RegisterUnitEditor = AgentHostOptions["editor"]["livePolicy"]["confirmAgentEditor"];

async function confirmUnit(target: SessionHandle, activation: UnitActivation, signal: AbortSignal | undefined,
  verifyConnection: () => void, scope: UnitPresentation, inbox: UnitInbox, register: RegisterUnitEditor) {
  const writer = target.bindWriter();
  const delivery = {
    signal: captureSignal(captureSignal(signal, activation.signal), target.writerSignal ?? target.signal)!,
    verifyCurrent() { writer.verify(); verifyConnection(); },
  };
  await target.awaitReadable(activation.head, delivery);
  const read = () => scope.acquireConfirmedRead(target);
  const selected = () => activeSite()?.store === activation.store && activeSite()?.focus === activation.focus;
  const presented = () => {
    const requests = inbox.read();
    return inbox.ready(target) === requests && scope.presented(target, requests);
  };
  await awaitUnitPresentation(delivery.signal, scope.subscribe, () => Boolean(presented() && selected()));
  checkProjectLiveScope(delivery);
  const requests = inbox.read();
  const value = read().model.buildContext;
  if (requests.error || value.finished) {
    throw editError(value.finished ? "collaboration_finished" : "result_unknown", "The target collaboration inbox is unavailable.");
  }
  const scopeId = await awaitCapture(register(target, activation.head, value.contextRevision), delivery.signal);
  function verifyCurrent() {
    checkProjectLiveScope(delivery);
    const latest = read();
    const now = latest.model.buildContext;
    if (now.contextRevision !== value.contextRevision || now.selectionRevision !== value.selectionRevision ||
        !sameWorkflowValue(now.unitScope, value.unitScope) || !sameWorkflowValue(now.writeRange, value.writeRange) ||
        !equalWriteMask(now.writeMask, value.writeMask) || now.finished || !matchesSavedHead(latest.snapshot.head, activation.head) ||
        !selected() || requests !== inbox.read() || !presented()) {
      throw editError("stale_guards", "The Unit editor changed before delivery.");
    }
  }
  verifyCurrent();
  return { signal: delivery.signal, verifyCurrent, value, scopeId };
}

type UnitWriterHost = {
  bind(session: string): AgentBuildBinding;
  inbox: UnitInbox;
  scope: UnitPresentation & Pick<ReturnType<typeof useAgentScope>, "captureUnitLock">;
  activate(opened: OpenProject, transfer: (id: string) => void): SessionHandle;
  register: RegisterUnitEditor;
};

export function createSiteUnitWriter({ bind, inbox, scope, activate, register }: UnitWriterHost) {
  return async function withSiteUnitWriter<T>(session: string, signal: AbortSignal | undefined, use: (unit: SiteUnitWriter) => Promise<T>) {
    const build = bind(session);
    const head = build.handle.readHistory()?.head;
    if (!head) throw editError("stale_guards", "Read the current project before changing its Unit.");
    const life = captureSignal(signal, build.handle.writerSignal ?? build.handle.signal)!;
    build.handle.admitPublishedRead();
    await build.handle.awaitReadable(head, { signal: life, verifyCurrent: build.verify });
    const readInbox = () => requireUnitInbox(build.handle, inbox.read, inbox.ready,
      (handle, requests) => scope.presented(handle, requests)?.model.buildContext);
    const initial = readInbox();
    function verifyInbox() {
      build.verify();
      if (readInbox() !== initial) throw editError("stale_guards", "The source collaboration inbox changed.");
    }
    return withAgentWriter(build, life, (writer, readSourceHead) => {
      const readHead = () => { verifyInbox(); return readSourceHead(); };
      const route = { ...writer, verifyCurrent() { writer.verifyCurrent(); verifyInbox(); }, readBuild() {
        verifyInbox();
        return writer.readBuild();
      } };
      return use({
        route, readHead,
        preflight(store, unitId, candidate) {
          const unit = store.frame.plan.units.find(unit => unit.id === unitId)!;
          const prospective = applyUnitScope(scope.captureUnitLock(), {
            binding: store.binding(unitId), origin: unit.origin,
            sourceRevision: store.frame.heads[unitId].project.manifest.sourceRevision,
          }, buildProjectBounds(candidate.summary.size));
          if (!isIdentifier(candidate.id, 80) || candidate.summary.title.length > 256 || !candidate.summary.title ||
              new TextEncoder().encode(JSON.stringify(prospective.unitScope)).length > 500_000) {
            throw editError("unit_unavailable", "The Unit exceeds the limits for project handoff or scope delivery.");
          }
        },
        activate(opened, transfer) {
          readHead();
          if (!opened) return build.handle;
          return activate(opened, transfer);
        },
        confirm(target, activation, verifyConnection) {
          return confirmUnit(target, activation, signal, verifyConnection, scope, inbox, register);
        },
      });
    });
  };
}

export function useAgentHost({ project, handle, editor, materials, panels, projectEffects, projectActionsLocked }: AgentHostOptions) {
  const scope = useAgentScope(project?.size, editor.view.maxLayer, (current, domain) => {
    editor.livePolicy.publishDomain(current, domain);
    editor.livePolicy.observePredecessor(current);
  });
  const inbox = useAgentInbox(project?.id, handle, scope.advance);
  const relayHandoff = useRef<RelayHandoff>({ current: null, epoch: 0 }).current;
  const renderWriter = useRef<{ session: string; readHead: () => unknown }>(null);
  useLayoutEffect(() => observeRelayPreference(relayHandoff), [relayHandoff]);
  const { mode, layer, clip, cut, brush, tool, side, structureView } = editor.view;
  const { all, hidden, isolated, agentIsolated } = editor.parts;
  const { sharedSelection } = editor.selection;
  const { blockCatalog, catalog } = materials;
  const buildContext = useMemo(() => project && buildSnapshot(project, editor, buildView(editor, panels.showDetails, panels.dialog),
    blockCatalog, scope.scope, inbox.requests),
  [project, blockCatalog, scope.scope, inbox.requests, mode, layer, clip, cut, brush, tool, side, structureView, all,
    hidden, isolated, agentIsolated, sharedSelection, panels.showDetails, panels.dialog]);

  const model = buildContext && connectionModel(buildContext, editor, catalog);

  function bind(session: string) {
    return bindAgentBuild(requireAgentSession(handle, session), scope, inbox.read);
  }

  function inboxCommand(session: string, signal?: AbortSignal) {
    return { build: bind(session), inbox, scope, signal };
  }

  function publishCommitted(current: Project, committedHandle: SessionHandle, publishRead?: () => ConfirmedReadSnapshot | undefined) {
    if (model) {
      const { buildContext } = model;
      scope.publishCommitted(current, committedHandle, editor.selection, buildContext, inbox.requests, materials.publishCommitted());
      scope.publishPresentation(committedHandle, current, editor.view, publishRead?.(), buildContext, editor.selection, model,
        { catalog, previews: materials.previews, baseReady: materials.baseReady });
    }
  }

  function withAgentEffectWriter<T>(session: string, signal: AbortSignal | undefined,
    use: (route: AgentEffectScope, head: () => ProjectHead) => Promise<T>, purpose?: "render") {
    signal?.throwIfAborted();
    return withAgentWriter(bind(session), signal, async (writer, readHead) => {
      const renderEffect = purpose === "render" ? { session, readHead } : undefined;
      try {
        if (renderEffect) renderWriter.current = renderEffect;
        return await use(writer, readHead);
      } finally {
        if (renderWriter.current === renderEffect) renderWriter.current = null;
      }
    });
  }

  const unitReset = useRef<ReturnType<typeof scope.captureUnitLock>>(undefined);

  const withSiteUnitWriter = createSiteUnitWriter({
    bind, inbox, scope, register: editor.livePolicy.confirmAgentEditor,
    activate(opened, transfer) {
      unitReset.current = scope.captureUnitLock();
      try {
        transfer(opened.id);
        return projectEffects.activate(opened);
      }
      finally { unitReset.current = undefined; }
    },
  });

  const capture = { editor, materials: materials.settle, saveExport: projectEffects.saveExport };
  const acquireConfirmedRead = (session: string) => scope.acquireConfirmedRead(requireAgentSession(handle, session));
  const tools: RouteTools = {
    acquireConfirmedRead,
    admitRenderEffectRead(session) {
      const active = renderWriter.current;
      if (active?.session === session) active.readHead();
      else bind(session).readEdit();
    },
    withAgentEffectWriter,
    withSiteUnitWriter,
    readyRender: (_session, signal) => materials.readyRender(signal),
    siteRenderResources: materials.settle,
    loadBuildRequest: async (session, requestId) => loadBuildRequest(bind(session), requestId),
    runInboxTool: async (session, name, args, signal, writer) => runInboxCommand(inboxCommand(session, signal), name, args, writer),
    decorateInboxResult: async (session, name, result, owner) => decorateInboxResult(inboxCommand(session), name, result, owner),
    runProjectTool: async (session, name, args, transfer, authority) => runProjectCommand(bind(session), name, args, transfer, projectEffects,
      capture, panels.dismissDialog, authority),
    runStructureTool: async (session, name, args, operation) => runStructureCommand(bind(session), name, args, editor, panels, scope, operation),
    runNavigationTool: async (session, name, args, operation, writer) =>
      runNavigationCommand(bind(session), name, args, editor, projectActionsLocked, operation, writer),
    commitCandidate: async (session, authority, input) => applyCandidate(bind(session), authority, input),
    read: session => bind(session).readEdit(),
    readView: async (session, view, control) => readAgentView(bind(session), capture, view, control),
    prepareScene: async (session, args, guard, candidate) => prepareAgentScene(bind(session), capture, args, guard, candidate),
    prepareViewport: async (session, revision, guard) => prepareAgentViewport(bind(session), capture, revision, guard),
  };
  const session = handle?.id ?? "";
  return {
    model,
    publishCommitted, tools, session, relayHandoff,
    acquireConfirmedRead,
    readBuild: (session: string, allowBusy = false) => bind(session).readBuild(allowBusy),
    reset() {
      inbox.reset();
      scope.reset(unitReset.current);
    },
    panel: {
      requests: inbox.requests.requests, requestError: inbox.requests.error, requestTotal: inbox.requests.total, inbox: inbox.requests.inbox,
      submitRequest: async (text: string, files: readonly File[]) =>
        submitBuildRequest(inboxCommand(session), scope.currentScope().reference, text, files),
      loadOlderRequests: async (before: Parameters<typeof loadOlderBuildRequests>[1]) => loadOlderBuildRequests(bind(session), before),
      finishInbox: async () => finishCollaboration(inboxCommand(session)),
      openPublish: async (card: Parameters<typeof openInboxPublish>[1]) => openInboxPublish(bind(session), card),
      buildScope: { ...scope.scope, writeSuspended: scope.writeSuspended, current: editor.selection.currentBuildSelection, disabled: editor.toolsDisabled,
        change(change: BuildScopeChange) { if (!projectActionsLocked()) scope.changeScope(change); } },
    },
    workflowStage: {
      showPreview: structureView.showPreview,
      enter3D: () => editor.actions.changeView("3d"),
      focus(bounds, revealPreview) {
        if (revealPreview) editor.agent.setStructureView(view => ({ ...view, showPreview: true }));
        editor.agent.setAgentViewCommand({ id: crypto.randomUUID(), focus: bounds });
      },
    } satisfies WorkflowStageIntents,
  };
}
