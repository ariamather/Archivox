import type { WorkflowBoardProps } from "./workflowBoardState.ts";
import { WorkflowUnlock } from "../WorkflowReplicationWorkbench.tsx";
import { agentRelayMcpUrl } from "../agentRelay.ts";
import { errorText } from "../workflowBoardModel.ts";
import type { WorkflowNodeId, WorkflowNodeState } from "../../../../packages/core/src/workflow.ts";
import { loneConstructionHint, workflowScenarios, workflowStatusLabels, type WorkflowSceneChoice } from "../workflowBoardModel.ts";

export function TemplateToolbar({ selected, select, choiceDisabled, runActive, createDisabled, create, humanApproval, setHumanApproval, advance, advanceDisabled, choicesLocked }: {
  selected?: WorkflowSceneChoice; select: (choice: WorkflowSceneChoice) => void; choiceDisabled: (choice: WorkflowSceneChoice) => boolean;
  runActive: boolean; createDisabled: boolean; create: () => Promise<boolean>;
  humanApproval: boolean; setHumanApproval: (value: boolean) => void;
  advance: () => void; advanceDisabled: boolean; choicesLocked: boolean;
}) {
  return <form className="workflow-template-toolbar" onSubmit={event => { event.preventDefault(); if (!runActive) void create(); }}>
        <p>已有运行沿用其图与审批策略。新建时优先采用你明确选择的图，并遵守工程模式。仅做外观或自由审美委托可通过模型预览直接提交。</p>
        <div className="workflow-scene-cards" role="group" aria-label="选择建造场景">
          {workflowScenarios.map(([choice, [label, description]]) => <button type="button" key={choice}
            aria-label={label} aria-description={description} disabled={choiceDisabled(choice)} aria-pressed={selected === choice}
            onClick={() => select(choice)}>
            <strong>{label}</strong><span>{description}</span>
          </button>)}
        </div>
        <div className="workflow-template-extras">
          <button type="button" disabled={choiceDisabled("blank")} aria-pressed={selected === "blank"}
            onClick={() => select("blank")}>空白画布</button>
        </div>
        <label><input type="checkbox" checked={humanApproval} disabled={runActive || choicesLocked}
          onChange={event => setHumanApproval(event.target.checked)} /> 开启人工审批</label>
        {runActive && <span>{humanApproval ? "人工审批模式" : "自动审批模式"}</span>}
        {!humanApproval && <button type="button" className="workflow-primary" disabled={advanceDisabled} onClick={advance}>推进工作流</button>}
        {!runActive && <button type="submit" className="workflow-primary" disabled={createDisabled}>创建工作流</button>}
      </form>;
}

export function BoardProgress({ action, archiving, loading, blocked, stale, storageError, onReload, problem, clearProblem, notice,
  currentId, current, currentTitle, total, runActive, cancel, creationIssue, repair }: {
  action: string; archiving: boolean; loading: boolean; blocked: boolean; stale: boolean; storageError?: string;
  onReload: () => void; problem: string; clearProblem: () => void; notice: string; runActive: boolean; cancel: () => void;
  currentId?: string | null; current?: Pick<WorkflowNodeState, "status"> | null; currentTitle?: string | null; total: number;
  creationIssue?: string;
  repair?: { disabled: boolean; select: () => void };
}) {
  const alert = problem || storageError;
  const message = notice || (blocked ? "工程正在保存，暂时无法推进工作流。" : stale ?
    "工程历史已改变，请重跑所需阶段或归档本次运行。" : undefined);
  return <>
      <div className="workflow-progress">
        <p role="status">{action || (archiving ? "正在归档" : loading ? "正在读取工作流…" : currentId ?
          `${currentId} · ${currentTitle} · ${current && runActive ? workflowStatusLabels[current.status] : "待创建"}` :
          runActive && total ? "工作流已完成" : "当前连接没有可执行阶段")}</p>
        {action && <button type="button" onClick={() => cancel()}>取消操作</button>}
      </div>
      {alert && <div className="workflow-board-message">
        <p className="workflow-problem" role="alert">{alert}</p>
        <button type="button" onClick={onReload}>重新读取状态</button>
        {problem && <button type="button" onClick={() => clearProblem()}>清除消息</button>}
      </div>}
      {message && <p className="workflow-board-message" role="status">{message}</p>}
      {repair ? <div className="workflow-board-message"><span>{loneConstructionHint}</span>
        <button type="button" disabled={repair.disabled} onClick={repair.select}>
          补齐施工前置与验收</button></div> :
        creationIssue && <p className="workflow-board-message">{creationIssue}</p>}
  </>;
}


export function BoardFooter({ runActive, mode, waiting, actions, stage, confirmArchive, archiving,
  graphDisabled, setConfirmArchive, setArchiving, setProblem, runAction }: Pick<WorkflowBoardProps, "actions" | "stage"> & {
  runActive: boolean; mode: WorkflowBoardProps["snapshot"]["head"]["mode"]; waiting: boolean; confirmArchive: boolean;
  archiving: boolean; graphDisabled: boolean; setConfirmArchive: (value: boolean) => void;
  setArchiving: (value: boolean) => void; setProblem: (text: string) => void;
  runAction: (label: string, task: (signal: AbortSignal) => Promise<void>) => Promise<boolean>;
}) {
  return <footer className="workflow-board-footer">
      {runActive && <div className="workflow-visibility" role="group" aria-label="三维工作流显示">
        <label><input type="checkbox" checked={stage.visibility.guides} onChange={event => stage.setVisible("guides", event.target.checked)} /> 导引框</label>
        <label><input type="checkbox" checked={stage.visibility.permits} onChange={event => stage.setVisible("permits", event.target.checked)} /> 开洞许可</label>
        <label><input type="checkbox" checked={stage.visibility.candidate} onChange={event => stage.setVisible("candidate", event.target.checked)} /> 显示施工候选</label>
      </div>}
      <div className="workflow-footer-actions">
        {!runActive && mode === "strict_replication" && actions.unlock &&
          <WorkflowUnlock disabled={waiting} unlock={() => runAction("正在解锁工程", async () => { await actions.unlock?.(); })} />}
        {runActive && (confirmArchive ? <>
          <button type="button" disabled={archiving} onClick={() => setConfirmArchive(false)}>取消归档</button>
          <button type="button" title="归档当前运行的进度与反馈" disabled={graphDisabled} onClick={async () => {
            setArchiving(true);
            setProblem("");
            try {
              await actions.archive();
              stage.showDraft();
              setConfirmArchive(false);

            } catch (error) { setProblem(errorText(error)); }
            finally { setArchiving(false); }
          }}>确认归档</button>
        </> : <button type="button" disabled={graphDisabled}
          onClick={() => setConfirmArchive(true)}>归档当前运行</button>)}
        <details className="workflow-connection"><summary>模型与 MCP</summary>
          <div>
            <p>内置模型使用 Agent 面板中配置的接口。MCP 客户端完成工程配对后，在初始化请求中声明工作流能力。</p>
            <p>MCP 地址 <code>{agentRelayMcpUrl}</code></p>
            <code>capabilities.experimental.voxelStudioWorkflow = {"{ version: 1 }"}</code>
          </div>
        </details>
      </div>
    </footer>;
}
