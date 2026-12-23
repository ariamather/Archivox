import { flushSync } from "react-dom";
import { sameUnitVersion } from "../../../../packages/agent-tools/src/unit-binding.ts";
import type { Publication } from "../confirmedReadPin.ts";
import { readPublishedWorkflow } from "../workflowPinnedGet.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BuildContext } from "../buildContext.ts";
import { sessionCandidateRead } from "../workflowCandidateRead.ts";
import { projectDocumentScope, checkProjectLiveScope } from "../projectStore/scope.ts";
import { bindWorkflowExecutionRoute, verifyWorkflowDelivery } from "../projectStore/workflowWrites.ts";
import { listenForProjectUpdates, type useProjectSession } from "../project/useProjectSession.ts";
import type { ConfirmedSceneWrite, ProjectSceneBinding } from "../projectWriteSet.ts";
import { isWorkflowMutation, type WorkflowCall, type WorkflowHost } from "../workflowEndpoint.ts";
import { matchesSavedHead } from "../projectWriteSet.ts";
import type { WorkflowServiceHost } from "../workflowReplicationServiceView.ts";
import { workflowHasRunningStage } from "../workflowRunGraph.ts";
import type { FloorScene } from "../WorkflowFloorPicker.tsx";
import type { WorkflowGuards, WorkflowRunRead } from "./workflowBoardState.ts";

const resourceKeys = ["blockCatalog", "writeMask", "writeRange"] as const;
const workflowUpdates = "voxel-workflow-update";
const loading: WorkflowRunRead = { status: "loading" };
type CompletedRead = Exclude<WorkflowRunRead, { status: "loading" }>;
export type WorkflowSession = NonNullable<ReturnType<typeof useProjectSession>["handle"]>;
export type ReadWorkflowBuild = (sessionId: string, allowBusy?: boolean) => BuildContext & ProjectSceneBinding & { selectionRevision: number };

function workflowSignal(session: AbortSignal, call = session) {
  return AbortSignal.any([session, call]);
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sameBuildRevision(live: BuildContext, expected: BuildContext) {
  return live.projectId === expected.projectId && live.revision === expected.revision &&
    live.contextRevision === expected.contextRevision && sameUnitVersion(live.unitScope, expected.unitScope);
}

export function useWorkflowRun({ projectId, handle, acquireRead, readBoundBuild, blockPreviews, setError }: {
  projectId?: string; handle?: WorkflowSession; acquireRead: (session: string) => Publication; readBoundBuild: ReadWorkflowBuild;
  blockPreviews: FloorScene["blockPreviews"]; setError: (message: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ session: string; read: CompletedRead }>();
  const sequence = useRef({ requested: 0, presented: 0 });
  const committed = useRef({ acquireRead, readBoundBuild, blockPreviews });
  useLayoutEffect(() => { committed.current = { acquireRead, readBoundBuild, blockPreviews }; }, [acquireRead, readBoundBuild, blockPreviews]);
  const read = loaded && loaded.session === handle?.id ? loaded.read : loading;

  const reload = useCallback(async (manual?: AbortSignal): Promise<boolean> => {
    if (!projectId || !handle?.isCurrent() || manual?.aborted) return false;
    const writer = handle.bindWriter();
    const writerSignal = handle.writerSignal;
    if (!writerSignal) return false;
    const signal = manual ? workflowSignal(writerSignal, manual) : writerSignal;
    const requests = sequence.current;
    const request = ++requests.requested;
    let result: CompletedRead;
    try {
      const saved = await sessionCandidateRead(handle).refresh(projectId, projectDocumentScope({ signal, verifyCurrent: writer.verify }));
      if (manual && !matchesSavedHead(saved.project, handle.readConfirmed().head)) {
        throw new Error("工程已更新，请重新读取工作流。");
      }
      result = saved;
    } catch (error) {
      result = { status: "error", message: errorText(error) };
    }

    // A later read supersedes this one only after it publishes.
    // Replacing the writer invalidates its reads immediately.
    if (request < requests.presented || !writer.isCurrent()) {
      if (manual && !manual.aborted && handle.isCurrent()) throw new Error("工作流状态已变化，请重新读取。");
      return false;
    }
    if (signal.aborted) return false;
    requests.presented = request;
    flushSync(() => setLoaded(old => {
      const previous = old?.session === handle.id ? old : undefined;
      if (previous?.read === result) return previous;
      const read = result.status === "error" ? { ...result, row: previous?.read.row } : result;
      return { session: handle.id, read };
    }));
    return result.status === "ready";
  }, [handle, projectId]);

  const refreshBoard = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    if (!handle?.isCurrent() || signal.aborted) return false;
    await handle.refresh();
    return reload(signal);
  }, [handle, reload]);

  const reportError = useCallback((failure: unknown) => {
    if (handle?.isCurrent()) setError(errorText(failure));
  }, [handle, setError]);

  useEffect(() => {
    if (!projectId || !handle) return;
    let active = true;
    const receive = async (data: unknown, refreshProject: boolean) => {
      const updated = typeof data === "string" ? data : (data as { projectId?: string } | null)?.projectId;
      if (updated !== projectId) return;
      try {
        if (refreshProject) await handle.refresh();
      } catch (failure) {
        if (active) reportError(failure);
      }
      if (active) await reload();
    };
    const receiveWindow = (event: Event) => void receive((event as CustomEvent).detail, false);
    window.addEventListener(workflowUpdates, receiveWindow);
    const channel = listenForProjectUpdates(workflowUpdates, event => void receive(event.data, true));
    void reload();
    return () => {
      active = false;
      window.removeEventListener(workflowUpdates, receiveWindow);
      channel?.close();
    };
  }, [handle, projectId, reload, reportError]);

  const bindBuild = useCallback(() => {
    if (!handle?.isCurrent()) throw new Error("工程已切换，请重新连接。");
    return { handle, readBuild: (allowBusy = false) => committed.current.readBoundBuild(handle.id, allowBusy) };
  }, [handle]);

  const bindReadScope = useCallback((signal?: AbortSignal) => {
    const { handle, readBuild } = bindBuild();
    const writer = handle.bindWriter();
    const writerSignal = handle.writerSignal;
    if (!writerSignal) throw new Error("工程已切换，请重新连接。");
    const expected = readBuild();
    const previews = committed.current.blockPreviews;
    const scope = projectDocumentScope({ signal: workflowSignal(writerSignal, signal), verifyCurrent() {
      writer.verify();
      const current = readBuild();
      if (!sameBuildRevision(current, expected) || current.selectionRevision !== expected.selectionRevision ||
          current.projectScene?.head !== expected.projectScene?.head || current.projectScene?.history !== expected.projectScene?.history ||
          current.templateDataVersion !== expected.templateDataVersion || committed.current.blockPreviews !== previews ||
          resourceKeys.some(key => current[key] !== expected[key])) {
        throw new Error("工程、协作范围或方块目录已改变，请重新读取。");
      }
    } });
    checkProjectLiveScope(scope);
    return scope;
  }, [bindBuild]);

  const call = useCallback<WorkflowCall>(async (name, args, caller, signal, owner, mutation, windowId, pin) => {
    const { handle, readBuild } = bindBuild();
    const writerSignal = handle.writerSignal;
    if (!writerSignal) throw new Error("工程已切换，请重新连接。");
    const actionSignal = workflowSignal(writerSignal, signal);
    if (name === "workflow.get") return readPublishedWorkflow(() => committed.current.acquireRead(handle.id), pin, args, caller, actionSignal);
    const context = readBuild();
    const writing = isWorkflowMutation(name);
    const operation = writing ? handle.beginOperation("正在保存工作流", { saving: true }) : undefined;
    const writer = operation ?? handle.bindWriter();
    let refreshedHead: ReturnType<WorkflowSession["readConfirmed"]>["head"] | undefined;
    const read = () => {
      writer.verify();
      return readBuild(writing);
    };
    const verify: WorkflowHost["verify"] = expected => {
      actionSignal.throwIfAborted();
      const live = read();
      if (!sameBuildRevision(live, expected) || resourceKeys.some(key => live[key] !== expected[key])) {
        throw new Error("工程、协作范围或方块目录已改变，请重新读取。");
      }
    };
    const service: WorkflowServiceHost = {
      read,
      verify,
      writeSessionId: handle.id,
      previews: () => committed.current.blockPreviews,
      replicationDataVersion: () => read().templateDataVersion,
      refresh: async (projectId: string, change?: ConfirmedSceneWrite) => {
        if (projectId !== context.projectId) throw new Error("工程已切换。");
        if (!operation) return handle.refresh();
        await operation.refresh(change);
        const { head } = handle.readConfirmed(true);
        if (change && !matchesSavedHead(head, change.head)) throw new Error("工程已更新，请重新读取工作流。");
        refreshedHead = head;
      },
      render: async (spec, blocks, renderSignal) => {
        const live = read();
        const previews = committed.current.blockPreviews;
        const { renderWorkflowView } = await import("../workflowRender.ts");
        verify(live);
        return renderWorkflowView(spec, blocks, { size: live.size, dataVersion: live.templateDataVersion, previews }, renderSignal ?? actionSignal);
      },
    };
    try {
      actionSignal.throwIfAborted();
      const route = operation && bindWorkflowExecutionRoute(handle.readConfirmed(true), context.projectScene,
        operation.scope, writerSignal, actionSignal, () => verify(context));
      const { executeWorkflowTool } = await import("../workflowService.ts");
      const result = await executeWorkflowTool(service, name, args, caller, writing ? signal : actionSignal, owner, mutation, windowId, route);
      verifyWorkflowDelivery(result, signal, { signal: actionSignal, verifyCurrent: writer.verify },
        () => handle.readConfirmed(true).head, refreshedHead);
      return result;
    } finally {
      if (operation) {
        try { await reload(); }
        finally { operation.release(); }
      }
    }
  }, [bindBuild, reload]);

  function guards(): WorkflowGuards {
    const { projectId, revision, contextRevision } = bindBuild().readBuild();
    return { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision };
  }

  function readAdvanceScope() {
    const { projectId, contextRevision, selectionRevision } = bindBuild().readBuild();
    return { projectId, contextRevision, selectionKey: String(selectionRevision) };
  }

  async function unlock(onUnlocked: () => void) {
    const { handle, readBuild } = bindBuild();
    const context = readBuild();
    const writerSignal = handle.writerSignal;
    if (!writerSignal) throw new Error("工程已切换，请重新连接。");
    const operation = handle.beginOperation("正在解锁工程", { saving: true });
    function verify() {
      operation.verify();
      if (!sameBuildRevision(readBuild(true), context)) throw new Error("工程或协作范围已改变，请重新读取。");
    }
    try {
      const { unlockProjectWithoutWorkflow } = await import("../workflowReplicationServiceStorage.ts");
      const route = bindWorkflowExecutionRoute(handle.readConfirmed(true), context.projectScene, operation.scope, writerSignal, writerSignal, verify);
      await unlockProjectWithoutWorkflow(context, route.scope, route.scene.head);
      await operation.refresh();
      await reload();
      if (handle.isCurrent()) onUnlocked();
    } finally {
      operation.release();
    }
  }

  async function archive() {
    const { handle, readBuild } = bindBuild();
    const current = readBuild();
    const saved = read.row?.run;
    if (read.status !== "ready" || !saved || saved.projectId !== current.projectId ||
        workflowHasRunningStage(saved)) {
      throw new Error("请先结束当前阶段操作并重新读取进度。");
    }
    const writerSignal = handle.writerSignal;
    if (!writerSignal) throw new Error("工程已切换，请重新连接。");
    const operation = handle.beginOperation("正在归档工作流", { saving: true });
    try {
      const { archiveWorkflowRun } = await import("../workflowStorage.ts");
      const route = bindWorkflowExecutionRoute(handle.readConfirmed(true), current.projectScene, operation.scope, writerSignal, writerSignal, () => {
        operation.verify();
        if (!sameBuildRevision(readBuild(true), current)) throw new Error("工程或协作范围已改变，请重新读取。");
      });
      if (!matchesSavedHead(read.project, route.scene.head)) throw new Error("工程已更新，请重新读取工作流。");
      const scope = route.scope;
      await archiveWorkflowRun(current.projectId, saved.runVersion, scope, route.scene.head, saved.runId);
      await reload();
    } finally {
      operation.release();
    }
  }

  return { read, call, guards, readAdvanceScope, bindReadScope, refreshBoard, unlock, archive };
}
