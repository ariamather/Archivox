import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { useEffect, useRef, useState } from "react";
import { agentRequestUpdates } from "../agentNotes";
import { readBuildRequests, type BuildRequestSummary } from "../buildRequests";
import type { InboxState } from "../agentInboxStorage";
import { listenForProjectUpdates } from "../project/useProjectSession";
import type { SessionHandle } from "./useAgentScope";

export type RequestList = { requests: readonly BuildRequestSummary[]; total?: number; error?: string;
  pending?: readonly BuildRequestSummary[]; pendingTotal?: number; inbox?: InboxState };
const emptyRequestList: RequestList = { requests: [] };

function requestsChanged(next: RequestList, previous: RequestList) {
  return (next.inbox?.version ?? 0) !== (previous.inbox?.version ?? 0) ||
    next.total !== (previous.total ?? previous.requests.length) ||
    next.requests.length !== previous.requests.length ||
    next.requests.some((item, index) => item.id !== previous.requests[index].id);
}

export function requireUnitInbox<Handle>(handle: Handle, current: () => RequestList,
  ready: (handle: Handle) => RequestList | undefined, presentation: (handle: Handle, requests: RequestList) => { finished?: boolean } | undefined) {
  const requests = current();
  if (ready(handle) !== requests) throw editError("operation_busy", "Wait for the source collaboration inbox to load.");
  if (requests.error) throw editError("operation_busy", "Reload the source collaboration inbox in Studio.");
  const view = presentation(handle, requests);
  if (!view) throw editError("operation_busy", "Wait for the source collaboration inbox to be presented.");
  if (view.finished || requests.inbox?.finished) throw editError("collaboration_finished", "Wait for a new user request.");
  return requests;
}

export function useAgentInbox(projectId: string | undefined, handle: SessionHandle | undefined, advance: () => void) {
  const writerSignal = handle?.writerSignal;
  const [requests, setRequests] = useState(emptyRequestList);
  const current = useRef(requests);
  const readSequence = useRef(0);
  const loaded = useRef<{ handle: SessionHandle; requests: RequestList; isCurrent(): boolean }>(null);
  const seenByOwner = useRef(new Map<string, Set<string>>());

  function publish(next: RequestList) {
    current.current = next;
    setRequests(next);
  }

  function reset() {
    ++readSequence.current;
    loaded.current = null;
    seenByOwner.current.clear();
    publish(emptyRequestList);
  }

  async function refresh(projectId: string, handle: SessionHandle) {
    if (!handle.isCurrent()) return;
    const sequence = ++readSequence.current;
    loaded.current = null;
    const writer = handle.bindWriter();
    const isCurrent = () => writer.isCurrent() && readSequence.current === sequence;
    const previous = current.current;
    let next: RequestList;
    try { next = await readBuildRequests(projectId); }
    catch { next = { ...previous, error: "暂时无法读取已提交的协作请求。" }; }
    if (isCurrent()) {
      loaded.current = { handle, requests: next, isCurrent: writer.isCurrent };
      publish(next);
      if (!next.error && requestsChanged(next, previous)) advance();
    }
  }

  useEffect(() => {
    if (!projectId || !handle) return;
    const reload = () => void refresh(projectId, handle);
    const updates = listenForProjectUpdates(agentRequestUpdates, ({ data }) => { if (data === projectId) reload(); });
    reload();
    return () => {
      updates?.close();
      ++readSequence.current;
      loaded.current = null;
    };
  }, [projectId, handle, writerSignal]);

  function seen(owner: string) {
    let requests = seenByOwner.current.get(owner);
    if (!requests) {
      requests = new Set();
      seenByOwner.current.set(owner, requests);
    }
    return requests;
  }

  return { requests, ready: (handle: SessionHandle) => loaded.current?.handle === handle && loaded.current.isCurrent() ? loaded.current.requests : undefined, read: () => current.current, publish, reset, refresh, seen };
}
