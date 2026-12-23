import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { contains } from "../../../../packages/agent-tools/src/index";
import type { TemplateEditDiff } from "../../../../packages/agent-tools/src/template-edit";
import type { BuildEditDiff } from "../../../../packages/agent-tools/src/build-edit";
import type { AgentReceipt } from "../projectStore/agentWrites.ts";
import { requestProviderProposal, normalizeProviderConfig, type ProviderAttachment, type ProviderConfig } from "../agentProvider";
import { errorText as describe, seedCreationIssue } from "../workflowBoardModel";
import { createWorkflowProviderResolver, runWorkflowWithProvider } from "../agentWorkflowProvider";
import { ProviderSettings } from "../ProviderSettings";
import { ProviderAttachments } from "../ProviderAttachments";
import type { DesktopAgentEvent } from "../projectStore/desktopAdapter.ts";
import { dispatch, relayDispatch } from "./router/dispatch";
import { resolveCall } from "./router/resolve";
import { forgetPreview, ownsPreview, previewKey } from "./router/previews";
import { openProviderScope, openWorkflowScope } from "./router/provider";
import { acceptsInboxScope, bindCall, captureInboxScope, matchesWorkflowScope, operationWindowId, sessionMounted, type InboxScope, type WorkflowBinding } from "./router/scope";
import type { AgentConnectionsProps, BindingHost, DispatchContext, PairedRelay, Preview, Review } from "./router/types";
import { useRelayConnection } from "./useRelayConnection";
import { LocalMcpPanel } from "./LocalMcpPanel";
import { WebOAuthPanel } from "./WebOAuthPanel";
import "./agent-connections.css";

export type { AgentConnectionsProps, RelayHandoff } from "./router/types";

type WorkspaceAction = { name: string; action: string; args: Record<string, unknown>; key: string; desktopEvent?: DesktopAgentEvent };
const settingsKey = "voxel:model-endpoint";
const previewTitle = { material: "换材预览", template: "模板改动预览", build: "建造改动预览" } as const;
const workflowFeedback = new Map([
  ["waiting_for_user", "工作流等待你在画板中查看并批准当前节点。"],
  ["succeeded", "工作流已完成。"],
  ["failed", "工作流节点失败。请在画板查看详情。"],
  ["input_required", "当前节点需要补充输入。请在画板查看详情。"],
  ["blocked", "工作流暂停。请在画板查看当前节点。"],
]);

function loadSettings() {
  try {
    const value = JSON.parse(localStorage.getItem(settingsKey) ?? "null");
    if (value?.kind === "byok") return normalizeProviderConfig(value.baseUrl, value.model);
  } catch { /* An endpoint can be configured again in this window. */ }
}

export function AgentConnections(props: AgentConnectionsProps) {
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const mounted = useRef(false);
  const [mode, setMode] = useState<"mcp" | "api">("mcp");
  const [settings, setSettings] = useState<ProviderConfig | undefined>(loadSettings);
  const [editingSettings, setEditingSettings] = useState(!settings);
  const [task, setTask] = useState("");
  const [requestId, setRequestId] = useState<string>();
  const [attachment, setAttachment] = useState<ProviderAttachment>({});
  const [allowBuildingView, setAllowBuildingView] = useState(false);
  const [sending, setSending] = useState(false);
  const [workflowProgress, setWorkflowProgress] = useState<string[]>([]);
  const [review, setReview] = useState<Review>();
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [workspaceAction, setWorkspaceAction] = useState<WorkspaceAction>();
  const selfContextChange = useRef<AbortController | null>(null);
  const inboxScope = useRef<InboxScope["current"]>(null);
  const [receipt, setReceipt] = useState<AgentReceipt & { opId: string; connection?: PairedRelay }>();
  const [feedback, setFeedback] = useState("");
  const provider = useRef<AbortController | null>(null);
  const workflowProvider = useRef<(WorkflowBinding & { controller: AbortController }) | null>(null);
  const [providerOwner] = useState(() => crypto.randomUUID());
  const staged = useRef<Preview | undefined>(undefined);
  const lastDraft = useRef<string | undefined>(undefined);
  const registerWorkflowInput = props.connection.registerWorkflowInput;

  const bindingHost: BindingHost = {
    readLatest: () => {
      const { model, tools, connection } = latest.current;
      return { model, tools, session: connection.session, relayHandoff: connection.relayHandoff, runWorkflowTool: connection.runWorkflowTool };
    },
    mounted: () => mounted.current,
    providerOwner,
    providerSignal: () => provider.current?.signal,
    readRelay: () => latest.current.connection.relayHandoff.active ?? null,
  };
  const router: DispatchContext = {
    captureInbox: (call, run) => captureInboxScope(inboxScope, provider.current, call, run),
    previews: { staged, discard, show: showPreview, beginApply,
      finishApply: () => { if (mounted.current) setApplying(false); } },
  };

  useLayoutEffect(() => {
    const instruction = task.trim();
    if (!registerWorkflowInput || !settings || !instruction || instruction.length > 4000) return;
    return registerWorkflowInput(async (request, signal) => {
      if (request.defaultInput) return;
      if (provider.current) return { message: "连接的模型正在处理另一项请求。" };
      const controller = new AbortController();
      provider.current = controller;
      setSending(true);
      try {
        const scope = workflowOptions(controller);
        const input = createWorkflowProviderResolver(settings, instruction, scope.options);
        return await input(request, AbortSignal.any([signal, controller.signal]));
      } finally {
        if (workflowProvider.current?.controller === controller) workflowProvider.current = null;
        if (provider.current === controller) {
          provider.current = null;
          setSending(false);
        }
      }
    });
  }, [registerWorkflowInput, settings, task, allowBuildingView]);

  useLayoutEffect(() => {
    const draft = props.model.providerDraft;
    if (!draft || draft.id === lastDraft.current) return;
    lastDraft.current = draft.id;
    clearProviderDraftResults();
    setMode("api");
    setTask(draft.text);
    setRequestId(draft.requestId);
    setAttachment(draft.attachment);
    setAllowBuildingView(false);
  }, [props.model.providerDraft]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      provider.current?.abort();
      provider.current = null;
      if (staged.current && !staged.current.connection) discard();
    };
  }, []);

  const { session, relayHandoff } = props.connection;
  const { projectId, title } = props.model.buildContext;
  const { view: relayView, mount: relayMount } = useRelayConnection({ session, projectId, projectTitle: title }, relayHandoff,
    connection => relayDispatch(bindingHost, router, connection), forgetConnection);

  useLayoutEffect(() => {
    const delivered = acceptsInboxScope(inboxScope, provider.current, props.model);
    const workflow = workflowProvider.current;
    const workflowScope = workflow && workflow.controller === provider.current && matchesWorkflowScope(workflow, bindingHost.readLatest());
    if (!delivered && !workflowScope && selfContextChange.current !== provider.current) provider.current?.abort();
    if (workspaceAction && workspaceAction.key !== props.model.scopeKey) setWorkspaceAction(undefined);
    if (staged.current && staged.current.scopeKey !== previewKey(staged.current, props.model)) discard();
  }, [props.model.scopeKey]);

  useEffect(() => {
    if (!review || props.model.buildContext.revision < review.generation) return;
    setReview(undefined);
    const build = props.model.buildContext;
    if (review.projectId !== build.projectId || review.contextRevision !== build.contextRevision || review.generation !== build.revision) {
      setFeedback("施工已保存。工程或参考范围随后发生变化，已停止复核。");
      return;
    }
    void verifyModelEdit(review);
  }, [review, props.model.buildContext]);

  async function withProvider(
    run: (controller: AbortController) => Promise<void>,
    aborted = "请求已停止。",
    failure = "",
  ) {
    if (provider.current) return;
    const controller = new AbortController();
    provider.current = controller;
    setSending(true);
    try {
      await run(controller);
    } catch (error) {
      if (provider.current === controller) setFeedback(controller.signal.aborted ? aborted : failure + describe(error));
    } finally {
      if (workflowProvider.current?.controller === controller) workflowProvider.current = null;
      if (provider.current === controller) {
        provider.current = null;
        setSending(false);
      }
    }
  }

  function verifyModelEdit(review: Review) {
    return withProvider(async controller => {
      const scope = openProviderScope(bindingHost, router, controller, "reviewOnly", { allowImages: review.allowBuildingView }, captureScope(controller));
      const instruction = `施工后复核：已确认应用 ${review.changed} 格。请重读参考位置和目标范围，核对改动，并可用同一机位复拍，再回复检查结果。原任务：${review.task}`.slice(0, 4000);
      const answer = await requestProviderProposal(review.settings, instruction, scope.summary, controller.signal, {
        reviewOnly: true, requestId: review.requestId, allowBuildingView: review.allowBuildingView, read: scope.read,
      });
      scope.verify();
      if (answer.kind === "message") setFeedback(answer.message);
    }, "施工已保存。复核已停止。", "施工已保存。模型复核失败：");
  }

  function captureScope(controller: AbortController) {
    return <T,>(run: () => T) => {
      selfContextChange.current = controller;
      try { return flushSync(run); }
      finally { selfContextChange.current = null; }
    };
  }

  function discard() {
    if (staged.current) forgetPreview(staged.current);
    staged.current = undefined;
    setPreview(undefined);
  }

  function clearProviderDraftResults() {
    provider.current?.abort();
    provider.current = null;
    setSending(false);
    if (staged.current?.owner === providerOwner) discard();
    setWorkspaceAction(undefined);
    setReview(undefined);
    setFeedback("");
  }

  function showPreview(item: Preview) {
    setPreview(item);
    setReceipt(undefined);
    setFeedback("");
  }

  function beginApply() {
    const draftAtApply = lastDraft.current;
    setApplying(true);
    return (item: Preview, committed: AgentReceipt, opId: string) => {
      if (!currentPreview(item) || item.owner === providerOwner && lastDraft.current !== draftAtApply) return;
      setReceipt({ ...committed, opId, connection: item.connection });
      setFeedback("");
      if (item.kind === "build" && item.review) {
        setReview({ ...item.review, generation: committed.generationAfter, changed: committed.diff.changed });
      }
    };
  }

  function forgetConnection(connection: PairedRelay) {
    if (staged.current?.connection === connection) discard();
    setReceipt(current => current?.connection === connection ? undefined : current);
  }

  function saveSettings(config: ProviderConfig) {
    setSettings(config);
    setEditingSettings(false);
    try { localStorage.setItem(settingsKey, JSON.stringify(config)); } catch { /* Use the settings in memory. */ }
  }

  function propose(materialOnly = false) {
    if (!settings) return;
    return withProvider(async controller => {
      setFeedback("");
      if (staged.current?.owner === providerOwner) discard();
      setWorkspaceAction(undefined);
      const allowBuildOperations = !latest.current.model.buildContext.finished;
      const scope = openProviderScope(bindingHost, router, controller, materialOnly ? "materialOnly" : "general",
        { allowImages: allowBuildingView, allowBuildOperations }, captureScope(controller));
      if (attachment.positions?.some(position => !contains(latest.current.model.buildContext.projectBounds, position))) {
        throw new Error("标记坐标超出工程范围。");
      }
      const instruction = task.trim();
      const answer = await requestProviderProposal(settings, instruction, scope.summary, controller.signal, materialOnly ? undefined : {
        attachment, requestId, allowBuildingView, allowBuildOperations, read: scope.read,
      });
      scope.verify();
      const { start } = scope;
      if (answer.kind === "message") setFeedback(answer.message);
      else if (answer.kind === "workspace") setWorkspaceAction({ ...answer, key: latest.current.model.scopeKey });
      else await scope.propose(answer, {
        settings, task: instruction, requestId, allowBuildingView, projectId: start.projectId,
        contextRevision: latest.current.model.buildContext.contextRevision, generation: start.generation, changed: 0,
      });
    });
  }

  function workflowOptions(controller: AbortController) {
    const scope = openWorkflowScope(bindingHost, router, controller, allowBuildingView);
    workflowProvider.current = scope.binding;
    return scope;
  }

  function advanceWorkflow() {
    if (!settings || !latest.current.connection.runWorkflowTool) return;
    return withProvider(async controller => {
      const { options, currentWorkspace } = workflowOptions(controller);
      setFeedback("");
      setWorkflowProgress([]);
      const answer = await runWorkflowWithProvider(settings, task, {
        ...options,
        creation: () => {
          currentWorkspace();
          const { workflowSeed, freePlotIssue } = latest.current.connection;
          const issue = seedCreationIssue(workflowSeed.graph, freePlotIssue);
          if (issue) throw new Error(issue);
          return workflowSeed;
        },
        onNode: nodeId => {
          currentWorkspace();
          setWorkflowProgress(progress => [...progress, nodeId]);
        },
      }, controller.signal);
      currentWorkspace();
      setFeedback(answer.message || workflowFeedback.get(answer.reason ?? "") || workflowFeedback.get(answer.status) || "工作流进度已保存。");
    });
  }

  const materialTask = Boolean(props.model.selectionName && !requestId && !attachment.image && !attachment.positions?.length);
  const visiblePreview = preview && currentPreview(preview) && preview.scopeKey === previewKey(preview, props.model) ? preview : undefined;

  function currentPreview(item: Preview) {
    const { session } = latest.current.connection;
    if (!mounted.current || item.authority.windowId !== operationWindowId(session, item.connection)) return false;
    if (!item.connection) return item.owner === providerOwner;
    return bindingHost.readRelay() === item.connection && !item.connection.controller.signal.aborted;
  }

  async function confirmPreview(item: Preview) {
    if (staged.current !== item || !currentPreview(item)) return;
    try {
      const call = bindCall(bindingHost, item.connection ?? providerOwner, { kind: "applyPreview" });
      if (ownsPreview(item, call)) await dispatch(router, resolveCall(call, "edit_commit", { opId: item.commitId, previewId: item.previewId }));
    } catch (error) {
      if (staged.current === item) setFeedback(describe(error));
    }
  }

  async function confirmWorkspaceAction(action: WorkspaceAction) {
    if (action.key !== latest.current.model.scopeKey) return;
    const call = { ...bindCall(bindingHost, providerOwner, { kind: "confirm", context: { allowImages: allowBuildingView } }),
      desktopEvent: action.desktopEvent };
    const draft = lastDraft.current;
    const draftActive = () => sessionMounted(bindingHost, call.session) && lastDraft.current === draft;
    setApplying(true);
    try {
      const result = await dispatch(router, resolveCall(call, action.name, action.args));
      call.verify();
      if (!draftActive()) return;
      const error = (result as { error?: { message?: string } } | null)?.error;
      if (error?.message) setFeedback(error.message);
      else setFeedback("操作已完成。");
    } catch (error) {
      if (draftActive()) setFeedback(describe(error));
    } finally {
      if (sessionMounted(bindingHost, call.session)) {
        setApplying(false);
        setWorkspaceAction(current => current === action ? undefined : current);
      }
    }
  }
  return <section className="agent-connections" aria-label="实时协作">
    <div className="agent-methods">
      <button type="button" aria-pressed={mode === "mcp"} onClick={() => setMode("mcp")}>MCP</button>
      <button type="button" aria-pressed={mode === "api"} onClick={() => setMode("api")}>模型 API</button>
    </div>
    <p className="agent-scope">{props.model.selectionName ?? "请在画布或结构面板中选取范围"}</p>
    {mode === "mcp" ? <RelayPanel view={relayView} mount={relayMount} title={title} />
      : <ProviderMethod settings={settings} editing={editingSettings} sending={sending} applying={applying}
          task={task} requestId={requestId} attachment={attachment} allowBuildingView={allowBuildingView}
          workflowProgress={workflowProgress} markedPosition={props.model.markedPosition} canAdvanceWorkflow={!!props.connection.runWorkflowTool}
          materialTask={materialTask} saveSettings={saveSettings} editSettings={() => setEditingSettings(true)}
          setTask={setTask} setAttachment={setAttachment} setAllowBuildingView={setAllowBuildingView}
          removeRequest={() => { clearProviderDraftResults(); setRequestId(undefined); }}
          propose={propose} advanceWorkflow={advanceWorkflow} stop={() => provider.current?.abort()} />}
    {props.connection.openPendingReview && <button type="button" onClick={props.connection.openPendingReview}>前往画板查看并批准</button>}
    {workspaceAction && workspaceAction.key === props.model.scopeKey && <article className="agent-diff" aria-label="模型操作确认">
      <strong>模型请求执行 {workspaceAction.action}</strong>
      <details><summary>查看参数</summary><pre>{JSON.stringify(workspaceAction.args, null, 2)}</pre></details>
      <button type="button" disabled={applying} onClick={() => void confirmWorkspaceAction(workspaceAction)}>确认执行</button>
      <button type="button" disabled={applying} onClick={() => setWorkspaceAction(undefined)}>放弃操作</button>
    </article>}
    {props.model.showAgentPreview !== false && visiblePreview && <PreviewCard item={visiblePreview} applying={applying}
      apply={() => void confirmPreview(visiblePreview)} discard={() => {
        if (staged.current === visiblePreview && currentPreview(visiblePreview)) discard();
      }} />}
    {receipt && <div className="agent-receipt" data-op-id={receipt.opId} role="status">已应用 {receipt.diff.changed} 格 · 工程修订 {receipt.generationBefore} → {receipt.generationAfter}</div>}
    {feedback && <p className="agent-result" role="status">{feedback}</p>}
  </section>;
}

function ProviderMethod({ settings, editing, sending, applying, task, requestId, attachment, allowBuildingView,
  workflowProgress, markedPosition, canAdvanceWorkflow, materialTask, saveSettings, editSettings, setTask, setAttachment,
  setAllowBuildingView, removeRequest, propose, advanceWorkflow, stop }: {
  settings?: ProviderConfig; editing: boolean; sending: boolean; applying: boolean; task: string; requestId?: string;
  attachment: ProviderAttachment; allowBuildingView: boolean; workflowProgress: string[];
  markedPosition: AgentConnectionsProps["model"]["markedPosition"]; canAdvanceWorkflow: boolean; materialTask: boolean;
  saveSettings: (config: ProviderConfig) => void; editSettings: () => void; setTask: (task: string) => void;
  setAttachment: (attachment: ProviderAttachment) => void; setAllowBuildingView: (allowed: boolean) => void;
  removeRequest: () => void; propose: (materialOnly?: boolean) => void; advanceWorkflow: () => void; stop: () => void;
}) {
  const byokSettings = settings?.kind === "byok" ? settings : undefined;
  const cannotSend = !task.trim() || applying;
  return <div className="agent-method">
      {editing ? <ProviderSettings config={settings} onChange={saveSettings} disabled={sending} /> :
        <div className="agent-model"><strong>{byokSettings?.model}</strong>
          <small>{byokSettings?.baseUrl}</small>
          <button type="button" disabled={sending} onClick={editSettings}>模型设置</button></div>}
      {byokSettings && !editing && <form onSubmit={(e) => { e.preventDefault(); void propose(materialTask); }}>
        <label>建筑任务<textarea value={task} maxLength={4000} onChange={(e) => setTask(e.target.value)} placeholder="把选中的云杉楼梯换成深色橡木楼梯" /></label>
        {requestId && <div className="bound-request">
          <span>引用的协作请求 <code>{requestId}</code></span>
          <button type="button" disabled={sending || applying} onClick={removeRequest}>移除请求引用</button>
        </div>}
        <ProviderAttachments attachment={attachment} onChange={setAttachment} markedPosition={markedPosition} disabled={sending} />
        <label><input type="checkbox" checked={allowBuildingView} disabled={sending} onChange={event => setAllowBuildingView(event.target.checked)} />允许模型查看建筑截图</label>
        <p>请求模型预览会提出独立改动，供你确认后提交。它将任务、所引用的请求 ID 和已添加的附件发送到上述地址，并可读取本工程方块、部件及协作请求。参考施工经你确认后会自动复核；勾选截图允许施工前、复核时各取一张。{canAdvanceWorkflow && " 用模型推进工作流会继续已保存的节点。新建时使用画板当前选择的图和审批策略。模型会收到节点与导引数据。勾选后还可发送每个检查节点的多张候选截图。"}</p>
        {sending ? <button type="button" onClick={stop}>停止请求</button> :
          <>{materialTask && <button className="agent-primary" type="submit" disabled={cannotSend}
              title="只发送任务和选区材料摘要，由模型提出一对换材方块。">预览选区换材</button>}
            <fieldset><legend>建造与工作流</legend>
              <button type="button" disabled={cannotSend} onClick={() => void propose()}>请求模型预览</button>
              {canAdvanceWorkflow && <button type="button" disabled={cannotSend} onClick={() => void advanceWorkflow()}>用模型推进工作流</button>}
            </fieldset></>}
        {workflowProgress.length > 0 && <output aria-label="模型工作流节点">{workflowProgress.join(" → ")}</output>}
      </form>}
    </div>;
}

function RelayPanel({ view, mount, title }: ReturnType<typeof useRelayConnection> & { title: string }) {
  if (view.mode === "local") return <LocalMcpPanel view={view} title={title}
    pause={() => mount.current?.pause()} resume={() => mount.current?.resume()} retry={() => mount.current?.retry()} />;
  if (view.mode === "oauth") return <WebOAuthPanel view={view} title={title}
    pair={() => mount.current?.pair()} disconnect={() => void mount.current?.disconnect()} retry={() => mount.current?.retry()} />;
  const { status } = view;
  if (status.state === "unavailable") return <p role="status">此页面没有可用的 MCP 接入。</p>;
  if (status.state === "error" || status.state === "retrying") return <div className="agent-method">
    <p role="status">{status.state === "error" ? status.error : "正在重试 MCP 中继…"}</p>
    <button type="button" onClick={() => mount.current?.retry()}>重试</button>
  </div>;
  return <p role="status">正在检查 MCP 中继…</p>;
}

function previewSource(item: Preview) {
  if (!item.connection) return "模型 API";
  return item.connection.mode === "local" ? "本地 MCP" : "Web OAuth";
}

function PreviewCard({ item, applying, apply, discard }: { item: Preview; applying: boolean; apply: () => void; discard: () => void }) {
  return <article className="agent-diff" aria-label={previewTitle[item.kind]}>
      <strong>{previewTitle[item.kind]}</strong><small className="preview-source">{previewSource(item)}</small>
      {item.kind === "template" ? <TemplateDiff diff={item.diff} /> : item.kind === "build" ? <BuildDiff diff={item.diff} /> : <>
        <code>{item.diff.fromBlockId} → {item.diff.toBlockId}</code>
        <p>选区 {item.diff.inRange} 格 · 改动 {item.diff.changed} 格 · 跳过 {item.diff.skipped.total} 格</p>
        {!!item.diff.examples.changed.length && <details><summary>查看方块状态</summary>{item.diff.examples.changed.map(({ position, before, after }) =>
          <p key={[position.x,position.y,position.z].join(",")}>{position.x}, {position.y}, {position.z}<code>{before}</code><code>{after}</code></p>)}</details>}
      </>}
      <div className="agent-decision"><button type="button" disabled={applying} onClick={apply}>应用改动</button>
        <button type="button" disabled={applying} onClick={discard}>放弃预览</button></div>
    </article>;
}

function BuildDiff({ diff }: { diff: BuildEditDiff }) {
  return <>
    <p>改动 {diff.changed} 格 · 放置 {diff.placed} · 替换 {diff.replaced} · 清除 {diff.erased} · 未变 {diff.unchanged}</p>
    {!!diff.examples.length && <details><summary>查看 {diff.examples.length} 格方块状态</summary>{diff.examples.map(({ position, before, after }) =>
      <p key={[position.x, position.y, position.z].join(",")}>{position.x}, {position.y}, {position.z}<code>{before ?? "空"}</code><code>{after ?? "空"}</code></p>)}</details>}
  </>;
}

function TemplateDiff({ diff }: { diff: TemplateEditDiff }) {
  const { position, before, after, changed } = diff;
  return <>
    <p>X {position.x} · Y {position.y} · Z {position.z} · 改动 {changed} 格</p>
    {before.cells.map((cell, index) => {
      const next = after.cells[index];
      if (cell.enabled === next.enabled && cell.material === next.material && cell.itemId === next.itemId) return null;
      return <p key={cell.key}>{cell.key}<code>{cell.enabled ? cell.material : "空"}</code><code>{next.enabled ? next.material : "空"}</code>
        {cell.itemId !== next.itemId && <small>物品 {cell.itemId ?? "空"} → {next.itemId ?? "空"}</small>}</p>;
    })}
    {before.state !== after.state && <details><summary>查看方块状态</summary><code>{before.state}</code><code>{after.state}</code></details>}
  </>;
}
