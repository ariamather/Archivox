import { sessionCandidateRead } from "../workflowCandidateRead.ts";
import { confirmedScope, requireCurrentPresentation } from "./confirmedPresentation.ts";
import { useMemo, useRef, useState } from "react";
import type { ScopedEditContext } from "../../../../packages/agent-tools/src/index";
import type { BuildBlockCatalog } from "../../../../packages/agent-tools/src/build-operations";
import type { Project, useProjectSession } from "../project/useProjectSession";
import type { BuildSelection } from "@voxel/workflow-kernel/buildInspection";
import { buildSelectionBounds, emptyBuildScope, updateBuildScope, withBuildContext, type BuildContext, type BuildScopeChange } from "../buildContext";
import { projectContainsBox, sameProjectSize } from "../projectSize.ts";
import type { Size } from "../scene.ts";
import type { ConfirmedReadSnapshot } from "../project/confirmedRead.ts";
import type { AgentConnectionsProps } from "./router/types";
import type { useAgentMaterials } from "./useAgentMaterials";
import { pinnedBuildSnapshot, requestContext, type AgentEditor, type ConfirmedBuildContext, type LiveBuildContext } from "./buildSnapshot";
import type { RequestList } from "./useAgentInbox";
import { sameBuildRevision, type BuildRevision } from "./commands/guards";

export type SessionHandle = NonNullable<ReturnType<typeof useProjectSession>["handle"]>;

type ReadPresentation = {
  project: Project;
  view: AgentEditor["view"];
  model: Omit<AgentConnectionsProps["model"], "buildContext"> & { buildContext: ReturnType<typeof pinnedBuildSnapshot> };
  scope: ScopedEditContext;
  resources: Pick<ReturnType<typeof useAgentMaterials>, "catalog" | "previews" | "baseReady">;
};

export function requireAgentSession(handle: SessionHandle | undefined, session: string) {
  if (handle?.id !== session || !handle.isCurrent()) throw new Error("工程已切换，请重新连接。");
  return handle;
}

const suspendedWriteMask: ReadonlySet<string> = new Set();

function fitScope(scope: typeof emptyBuildScope, size: Size) {
  const { reference, writeRange, writeMask } = scope;
  const referenceBounds = buildSelectionBounds(reference);
  const clearReference = referenceBounds && !projectContainsBox(size, referenceBounds);
  const suspendWrite = writeRange && writeMask !== suspendedWriteMask && !projectContainsBox(size, writeRange);
  if (!clearReference && !suspendWrite) return scope;
  return { ...scope, reference: clearReference ? null : reference, writeMask: suspendWrite ? suspendedWriteMask : writeMask,
    contextRevision: scope.contextRevision + 1 };
}

export function useAgentScope(size: Size | undefined) {
  const [storedScope, setScope] = useState(emptyBuildScope);
  const scope = useMemo(() => size ? fitScope(storedScope, size) : storedScope, [size, storedScope]);
  const liveScope = useRef(storedScope);
  const selectionVersion = useRef({ key: "", revision: 0 });
  const confirmed = useRef<ReadPresentation>(null);
  const resourcesInLayout = useRef<ReadPresentation["resources"]>(null);
  const scene = useRef<ScopedEditContext>(null);
  const inbox = useRef<{ value: LiveBuildContext; scope: typeof emptyBuildScope; requests: RequestList }>(null);
  const listeners = useRef(new Set<() => void>());

  function notify() {
    for (const listener of listeners.current) listener();
  }

  function subscribe(listener: () => void) {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }

  function reset() {
    confirmed.current = null;
    scene.current = null;
    inbox.current = null;
    selectionVersion.current = { key: "", revision: 0 };
    liveScope.current = emptyBuildScope;
    setScope(emptyBuildScope);
    notify();
  }

  function advance(sentReference?: BuildSelection | null) {
    const previous = liveScope.current;
    const reference = previous.reference === sentReference ? null : previous.reference;
    const next = { ...previous, reference, contextRevision: previous.contextRevision + 1 };
    liveScope.current = next;
    setScope(next);
    notify();
  }

  function scopeAfterChange(previous: typeof emptyBuildScope, change: BuildScopeChange) {
    const updated = updateBuildScope(previous, change);
    const plot = inbox.current?.value.size;
    return updated !== previous && plot ? fitScope(updated, plot) : updated;
  }

  function changeScope(change: BuildScopeChange) {
    const previous = liveScope.current;
    const next = scopeAfterChange(previous, change);
    if (next === previous) return;
    liveScope.current = next;
    if (change.target === "write") {
      const selectionRevision = ++selectionVersion.current.revision;
      if (scene.current) {
        scene.current = { ...scene.current, selectionRevision, writeRange: next.writeRange, writeMask: next.writeMask };
      }
    }
    setScope(next);
    notify();
  }

  function scopeForPublication(size: Size, previous: LiveBuildContext | undefined, rangeKey: string) {
    const previousScope = liveScope.current;
    // The live scope can advance between render and layout. Reconcile that version before opening the read barrier.
    const next = previous && sameProjectSize(previous.size, size) ? previousScope : fitScope(previousScope, size);
    if (selectionVersion.current.key !== rangeKey || next.writeMask !== previousScope.writeMask) {
      selectionVersion.current = { key: rangeKey, revision: selectionVersion.current.revision + 1 };
    }
    return next;
  }

  function publishInbox(next: typeof emptyBuildScope, build: LiveBuildContext, requests: RequestList) {
    inbox.current = { value: next === scope ? build : withBuildContext(build, next), scope: next, requests };
    if (next !== liveScope.current) {
      liveScope.current = next;
      setScope(next);
      notify();
    }
  }

  function publishCommitted(project: Project, handle: SessionHandle, selection: AgentEditor["selection"],
    build: LiveBuildContext, requests: RequestList, catalogChanged: boolean) {
    const { rangeKey, agentRange, mask } = selection;
    const previous = inbox.current?.value;
    const next = scopeForPublication(project.size, previous, rangeKey);
    scene.current = {
      windowSessionId: handle.id, projectId: project.id, generation: project.generation, blockCatalog: build.blockCatalog,
      expandable: project.expandable, projectBounds: build.projectBounds, selectionRevision: selectionVersion.current.revision,
      selection: agentRange, selectionMask: mask, templateDataVersion: project.document?.dataVersion, scene: project.history,
      writeRange: next.writeRange, writeMask: next.writeMask,
    };
    publishInbox(next, build, requests);
    if (catalogChanged) advance();
    if (previous?.projectId === project.id && previous.revision !== project.generation && requests.inbox?.live) advance();
  }

  function publishPresentation(handle: SessionHandle, project: Project, view: AgentEditor["view"], snapshot: ConfirmedReadSnapshot | undefined, build: LiveBuildContext, selection: AgentEditor["selection"],
    model: AgentConnectionsProps["model"], resources: ReadPresentation["resources"]) {
    resourcesInLayout.current = resources;
    if (!snapshot) return;
    const buildContext = pinnedBuildSnapshot(build, snapshot, liveScope.current, selection, selectionVersion.current.revision);
    confirmed.current = { project, view, scope: confirmedScope(buildContext, snapshot.sessionEpoch), model: Object.freeze({ ...model, buildContext,
      scopeKey: [buildContext.revision, buildContext.contextRevision, model.selectionKey].join(":") }), resources: Object.freeze(resources) };
    sessionCandidateRead(handle).present(snapshot, confirmed.current);
  }

  function acquireConfirmedRead(handle: SessionHandle) {
    handle.admitPublishedRead();
    const lease = handle.acquireConfirmedRead();
    const presentation = confirmed.current;
    if (presentation?.model.buildContext.pageScene !== lease.snapshot.pageScene) throw new Error("工程已更新，请重新读取。");
    requireCurrentPresentation(presentation.model.buildContext, liveScope.current, selectionVersion.current.revision,
      presentation.resources.previews === resourcesInLayout.current!.previews);
    return { ...lease, ...presentation, candidates: sessionCandidateRead(handle) };
  }

  function readEdit(handle: SessionHandle, allowBusy = false) {
    const context = scene.current;
    if (context?.windowSessionId !== handle.id) throw new Error("工程已切换，请重新连接。");
    const projectScene = handle.readConfirmed(allowBusy);
    if (context.generation !== projectScene.head.generation) throw new Error("工程已更新，请重新读取。");
    return { ...context, scene: projectScene.history, projectScene };
  }

  function readInbox(handle: SessionHandle, requests: RequestList) {
    const snapshot = inbox.current;
    if (!handle.isCurrent() || !snapshot || scene.current?.windowSessionId !== handle.id) return;
    const currentScope = liveScope.current;
    if (currentScope === snapshot.scope && requests === snapshot.requests) return snapshot.value;
    return withBuildContext(snapshot.value, { ...currentScope, ...requestContext(requests) });
  }

  return {
    scope, writeSuspended: scope.writeMask === suspendedWriteMask, reset, advance, changeScope, subscribe,
    publishCommitted, publishPresentation, acquireConfirmedRead, readEdit, readInbox,
    currentScope: () => liveScope.current,
  };
}

export function bindAgentBuild(handle: SessionHandle, scope: ReturnType<typeof useAgentScope>, requests: () => RequestList) {
  const writer = handle.bindWriter();
  function readEdit(allowBusy = false) {
    writer.verify();
    return scope.readEdit(handle, allowBusy);
  }

  function readInbox() {
    if (writer.isCurrent()) return scope.readInbox(handle, requests());
  }

  function readBuild(allowBusy = false): ConfirmedBuildContext {
    const { generation, projectScene, selection, selectionMask, selectionRevision } = readEdit(allowBusy);
    const current = readInbox();
    if (!current) throw new Error("工程已切换，请重新打开工作流。");
    if (current.revision !== generation) throw new Error("工程已更新，请重新读取。");
    return withBuildContext(current, { projectScene, canvasRange: selection, canvasMask: selectionMask, selectionRevision });
  }

  function verifyBuild(expected: BuildRevision & Pick<BuildContext, "blockCatalog">) {
    const live = readBuild(true);
    if (!sameBuildRevision(live, expected) || live.blockCatalog !== expected.blockCatalog) {
      throw new Error("工程、协作范围或方块目录已改变，请重新读取。");
    }
  }

  return { handle, acquireConfirmedRead: () => scope.acquireConfirmedRead(handle), readEdit, readInbox, readBuild, verifyBuild, verify: writer.verify, isCurrent: writer.isCurrent };
}

export type AgentBuildBinding = ReturnType<typeof bindAgentBuild>;
