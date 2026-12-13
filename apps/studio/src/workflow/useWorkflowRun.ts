import { flushSync } from "react-dom";
import type { Publication } from "../confirmedReadPin.ts";
import { readPublishedWorkflow } from "../workflowPinnedGet.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BuildContext } from "../buildContext.ts";
import { sessionCandidateRead } from "../workflowCandidateRead.ts";
import { listenForProjectUpdates, type useProjectSession } from "../project/useProjectSession.ts";
import type { ConfirmedSceneWrite, ProjectSceneBinding } from "../storage.ts";
import { isWorkflowMutation, type WorkflowCall, type WorkflowHost } from "../workflowEndpoint.ts";
import { announceWorkflowUpdate } from "../workflowExecutionStorage.ts";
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
    live.contextRevision === expected.contextRevision;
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

  const reload = useCallback(async () => {
    if (!projectId || !handle?.isCurrent()) return;
    const requests = sequence.current;
    const request = ++requests.requested;
    const publish = (update: Parameters<typeof setLoaded>[0]) => {
      // A later notification can still be reading IDB when a mutation's own reload
      // completes. Only a result already presented can supersede that reload.
      if (request < requests.presented || !handle.isCurrent()) return;
      requests.presented = request;
      flushSync(() => setLoaded(update));
    };
    try {
      const read = await sessionCandidateRead(handle).refresh(projectId);
      publish(old => old?.session === handle.id && old.read === read ? old : { session: handle.id, read });
    } catch (error) {
      publish(old => ({ session: handle.id, read: {
        status: "error", row: old?.session === handle.id ? old.read.row : undefined, message: errorText(error),
      } }));
    }
  }, [handle, projectId]);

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

  const call = useCallback<WorkflowCall>(async (name, args, caller, signal, owner, mutation, windowId, pin) => {
    const { handle, readBuild } = bindBuild();
    const actionSignal = workflowSignal(handle.signal, signal);
    if (name === "workflow.get") return readPublishedWorkflow(() => committed.current.acquireRead(handle.id), pin, args, caller, actionSignal);
    const context = readBuild();
    const writing = isWorkflowMutation(name);
    const operation = writing ? handle.beginOperation("正在保存工作流", { saving: true }) : undefined;
    const writer = operation ?? handle.bindWriter();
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
      previews: () => committed.current.blockPreviews,
      replicationDataVersion: () => read().templateDataVersion,
      refresh: (projectId: string, change?: ConfirmedSceneWrite) => {
        if (projectId !== context.projectId) throw new Error("工程已切换。");
        return operation ? operation.refresh(change) : handle.refresh();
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
      const { executeWorkflowTool } = await import("../workflowService.ts");
      return await executeWorkflowTool(service, name, args, caller, actionSignal, owner, mutation, windowId);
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
    const operation = handle.beginOperation("正在解锁工程", { saving: true });
    function verify() {
      operation.verify();
      if (!sameBuildRevision(readBuild(true), context)) throw new Error("工程或协作范围已改变，请重新读取。");
    }
    try {
      const { unlockProjectWithoutWorkflow } = await import("../workflowReplicationServiceStorage.ts");
      await unlockProjectWithoutWorkflow(context, verify);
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
    if (!saved || saved.projectId !== current.projectId ||
        workflowHasRunningStage(saved)) {
      throw new Error("请先结束当前阶段操作并重新读取进度。");
    }
    const operation = handle.beginOperation("正在归档工作流", { saving: true });
    try {
      const { archiveWorkflowRun } = await import("../workflowStorage.ts");
      operation.verify();
      await archiveWorkflowRun(current.projectId, saved.runVersion);
      announceWorkflowUpdate(current.projectId);
      await reload();
    } finally {
      operation.release();
    }
  }

  return { read, call, guards, readAdvanceScope, reload, unlock, archive };
}
