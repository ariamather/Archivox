import { type Domain, EditorLivePolicy } from "../projectStore/session.ts";
import type { ProjectRecordEditSession } from "../projectStore/commit.ts";
import type { SessionHandle } from "../agent/useAgentScope.ts";
import { useRef, useLayoutEffect } from "react";
import { getProjectStorageOperations } from "../projectStore/binding.ts";
import { sameProjectExpected, sameProjectGuard } from "../projectStore/records.ts";

type LivePolicyReactDomain = Domain & { contextRevision: number };

type LivePolicyReactSelection = Pick<ProjectRecordEditSession, "selection" | "selectionMask">;

export function useEditorLivePolicy(handle: SessionHandle | undefined, selection: LivePolicyReactSelection) {
  const committed = useRef<{ handle: SessionHandle; signal: AbortSignal; policy: EditorLivePolicy }>(null);
  const writerSignal = handle?.writerSignal;
  useLayoutEffect(() => {
    if (!handle?.isCurrent() || !writerSignal || writerSignal.aborted) return;
    const binding = handle.bindWriter();
    const policy = new EditorLivePolicy({ id: handle.id, writer: { signal: writerSignal, verifyCurrent: binding.verify },
      read() {
        const source = handle.readHistory();
        if (source) return { head: source.head, workflow: source.history.workflowRef() };
      },
      async readImportedShell(head, guard, scope) {
        const { project, run } = await (await getProjectStorageOperations()).sides.workflowProjectState(head.id, scope);
        const slot = run && { runId: run.run.runId, runVersion: run.run.runVersion, archived: run.archived === true };
        if (!project || project.refsDigest !== head.refsDigest || !sameProjectExpected(project, head) || !run || !slot || !sameProjectGuard(slot, guard)) {
          throw new Error("工程工作流已改变，请重新操作。");
        }
        return run.run.shellSource === "imported_shell";
      },
    });
    const unregister = handle.registerLivePolicy(policy);
    committed.current = { handle, signal: writerSignal, policy };
    const close = () => {
      if (committed.current?.policy === policy) committed.current = null;
      policy.close();
    };
    writerSignal.addEventListener("abort", close, { once: true });
    return () => {
      writerSignal.removeEventListener("abort", close);
      close();
      unregister();
    };
  }, [handle, writerSignal]);

  function read(project = handle) {
    const value = committed.current;
    if (value && value.handle === project && value.signal === project?.writerSignal && !value.signal.aborted) return value.policy;
  }

  useLayoutEffect(() => { read()?.publishSelection(selection); });

  function publishDomain(project: SessionHandle, domain: LivePolicyReactDomain) { read(project)?.publishDomain(domain); }

  const observe = (policy: EditorLivePolicy) => policy.observe(async (id, scope) => (await getProjectStorageOperations()).readFacts(id, scope));

  function observePredecessor(project: SessionHandle) {
    const policy = read(project);
    if (!policy) return;
    void observe(policy).catch(() => {
      // The save path reads its own facts and surfaces failures under its operation scope.
    });
  }

  async function confirmAgentEditor(project: SessionHandle, head: Parameters<EditorLivePolicy["confirmAgentEditor"]>[0], revision: number) {
    const policy = read(project);
    if (!policy) throw new Error("工程编辑器已更改，请重新读取。");
    await observe(policy);
    return policy.confirmAgentEditor(head, revision);
  }

  return { read, publishDomain, observePredecessor, confirmAgentEditor };
}
