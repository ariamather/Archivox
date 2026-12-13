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

export function useAgentInbox(projectId: string | undefined, handle: SessionHandle | undefined, advance: () => void) {
  const [requests, setRequests] = useState(emptyRequestList);
  const current = useRef(requests);
  const readSequence = useRef(0);
  const seenByOwner = useRef(new Map<string, Set<string>>());

  function publish(next: RequestList) {
    current.current = next;
    setRequests(next);
  }

  function reset() {
    ++readSequence.current;
    seenByOwner.current.clear();
    publish(emptyRequestList);
  }

  async function refresh(projectId: string, handle: SessionHandle) {
    if (!handle.isCurrent()) return;
    const sequence = ++readSequence.current;
    const isCurrent = () => handle.isCurrent() && readSequence.current === sequence;
    while (isCurrent()) {
      const writer = handle.bindWriter();
      try {
        const next = await readBuildRequests(projectId);
        if (!isCurrent()) return;
        // Reloading the same project can replace the writer without restarting the effect.
        if (!writer.isCurrent()) continue;
        const previous = current.current;
        publish(next);
        if (requestsChanged(next, previous)) advance();
      } catch {
        if (!isCurrent()) return;
        if (!writer.isCurrent()) continue;
        publish({ ...current.current, error: "暂时无法读取已提交的协作请求。" });
      }
      return;
    }
  }

  useEffect(() => {
    if (!projectId || !handle) return;
    const reload = () => void refresh(projectId, handle);
    const updates = listenForProjectUpdates(agentRequestUpdates, ({ data }) => { if (data === projectId) reload(); });
    reload();
    return () => updates?.close();
  }, [projectId, handle]);

  function seen(owner: string) {
    let requests = seenByOwner.current.get(owner);
    if (!requests) {
      requests = new Set();
      seenByOwner.current.set(owner, requests);
    }
    return requests;
  }

  return { requests, read: () => current.current, publish, reset, refresh, seen };
}
