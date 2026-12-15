import { useLayoutEffect, useMemo, useRef } from "react";
import type { ConfirmedReadSnapshot } from "../project/confirmedRead.ts";
import type { Project } from "../project/useProjectSession";
import type { BuildScopeChange } from "../buildContext";
import type { WorkflowStageIntents } from "../workflow/useWorkflowStage";
import { applyViewClip } from "@voxel/workflow-kernel/buildInspection";
import type { AgentConnectionsProps, RelayHandoff, RouteTools } from "./router/types";
import { buildSnapshot, buildView, type LiveBuildContext, type AgentEditor } from "./buildSnapshot";
import { bindAgentBuild, requireAgentSession, useAgentScope, type SessionHandle } from "./useAgentScope";
import { useAgentInbox } from "./useAgentInbox";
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
  editor: AgentEditor;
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

export function useAgentHost({ project, handle, editor, materials, panels, projectEffects, projectActionsLocked }: AgentHostOptions) {
  const scope = useAgentScope(project?.size);
  const inbox = useAgentInbox(project?.id, handle, scope.advance);
  const relayHandoff = useRef<RelayHandoff>({ current: null, epoch: 0 }).current;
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

  const capture = { editor, materials: materials.settle, saveExport: projectEffects.saveExport };
  const acquireConfirmedRead = (session: string) => scope.acquireConfirmedRead(requireAgentSession(handle, session));
  const tools: RouteTools = {
    acquireConfirmedRead,
    readyRender: (_session, signal) => materials.readyRender(signal),
    loadBuildRequest: async (session, requestId) => loadBuildRequest(bind(session), requestId),
    runInboxTool: async (session, name, args, signal) => runInboxCommand(inboxCommand(session, signal), name, args),
    decorateInboxResult: async (session, name, result, owner) => decorateInboxResult(inboxCommand(session), name, result, owner),
    runProjectTool: async (session, name, args, transfer, authority) => runProjectCommand(bind(session), name, args, transfer, projectEffects,
      capture, panels.dismissDialog, authority),
    runStructureTool: async (session, name, args, operation) => runStructureCommand(bind(session), name, args, editor, panels, scope, operation),
    runNavigationTool: async (session, name, args, operation) => runNavigationCommand(bind(session), name, args, editor, projectActionsLocked, operation),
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
      scope.reset();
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
