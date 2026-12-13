import type { useWorkflowHost } from "../workflow/useWorkflowHost";
import { lazy, Suspense } from "react";
import { AgentPanel } from "./AgentPanel";
import type { useAgentHost } from "./useAgentHost";
import type { RegisterWorkflowInput } from "../workflowAdvance";

const AgentConnections = lazy(async () => {
  const { AgentConnections } = await import("./AgentConnections");
  return { default: AgentConnections };
});

type Workflow = ReturnType<typeof useWorkflowHost>["agent"] & { registerAdvanceInput?: RegisterWorkflowInput };
type SaveStatus = { failed?: boolean; pending?: number; saving: boolean; busy: string };

function workflowStatus(readStatus: Workflow["readStatus"], save: SaveStatus) {
  if (readStatus === "loading") return "正在读取工作流…";
  if (readStatus === "error") return "工作流读取失败";
  if (save.failed) return "工程保存失败或冲突";
  if (save.pending || save.saving) return "工程正在保存";
  return save.busy ? "工程正在处理" : "已连接当前工程";
}

export function AgentDrawer({ agent, workflow, save, visible, openWorkflow }: {
  agent: Pick<ReturnType<typeof useAgentHost>, "model" | "tools" | "session" | "relayHandoff" | "panel">;
  workflow: Workflow; save: SaveStatus; visible: boolean; openWorkflow: () => void;
}) {
  const { model, tools, session, relayHandoff, panel } = agent;
  if (!model) return null;
  const connection = { session, relayHandoff, runWorkflowTool: workflow.call, workflowSeed: workflow.seed,
    freePlotIssue: workflow.freePlotIssue, openPendingReview: workflow.pendingReview ? openWorkflow : undefined,
    registerWorkflowInput: workflow.registerAdvanceInput };
  return <aside id="build-agent" className="agent-drawer" aria-label="建筑 Agent" hidden={!visible}>
    <AgentPanel key={session} workflowStatus={workflowStatus(workflow.readStatus, save)} {...panel}
      collaboration={providerDraft => <Suspense fallback={null}>
        <AgentConnections model={{ ...model, providerDraft }} tools={tools} connection={connection} />
      </Suspense>} />
  </aside>;
}
