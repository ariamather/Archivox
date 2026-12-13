import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { contains } from "../../../../packages/agent-tools/src/index";
import type { TemplateEditDiff } from "../../../../packages/agent-tools/src/template-edit";
import type { BuildEditDiff } from "../../../../packages/agent-tools/src/build-edit";
import type { AgentReceipt } from "../storage";
import { agentRelayAvailable, agentRelayHosted, agentRelayMcpUrl, connectAgentRelay, type AgentRelayAuthMode, type AgentRelayStatus } from "../agentRelay";
import { requestProviderProposal, normalizeProviderConfig, type ProviderAttachment, type ProviderConfig } from "../agentProvider";
import { errorText as describe, seedCreationIssue } from "../workflowBoardModel";
import { createWorkflowProviderResolver, runWorkflowWithProvider } from "../agentWorkflowProvider";
import { getNativeBridge } from "../nativeBridge";
import { ProviderSettings } from "../ProviderSettings";
import { ProviderAttachments } from "../ProviderAttachments";
import { dispatch, relayDispatch } from "./router/dispatch";
import { resolveCall } from "./router/resolve";
import { forgetPreview, previewKey } from "./router/previews";
import { openProviderScope, openWorkflowScope } from "./router/provider";
import { acceptsInboxScope, bindCall, captureInboxScope, matchesWorkflowScope, sessionMounted, type InboxScope, type WorkflowBinding } from "./router/scope";
import type { AgentConnectionsProps, BindingHost, DispatchContext, PairedRelay, Preview, RelayHandoff, Review } from "./router/types";
import { relayExpiry, useDirectRelayPrompt } from "./useDirectRelayPrompt";
import "./agent-connections.css";

export type { AgentConnectionsProps, RelayHandoff } from "./router/types";

type WorkspaceAction = { name: string; action: string; args: Record<string, unknown>; key: string };
const settingsKey = "voxel:model-endpoint";
const previewTitle = { material: "换材预览", template: "模板改动预览", build: "建造改动预览" } as const;
const pairingStates = new Set(["waiting", "connected", "connecting", "reconnecting"]);
const closeUnconfirmed = "工作台已断开，旧授权的撤销尚未确认。请恢复中继连接后再试。";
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

async function confirmRelayClose(handoff: RelayHandoff) {
  const close = handoff.pendingClose;
  if (close && !await close()) return false;
  if (handoff.pendingClose === close) handoff.pendingClose = undefined;
  return true;
}

function retireRelay(connection: PairedRelay, handoff: RelayHandoff) {
  handoff.pendingClose = connection.close;
  connection.controller.abort();
  return confirmRelayClose(handoff);
}

export function AgentConnections(props: AgentConnectionsProps) {
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const mounted = useRef(false);
  const page = useRef({ active: true });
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
  const [status, setStatus] = useState<AgentRelayStatus>({ state: "closed" });
  const [closing, setClosing] = useState(false);
  const changingRelay = useRef(false);
  const [preview, setPreview] = useState<Preview>();
  const [workspaceAction, setWorkspaceAction] = useState<WorkspaceAction>();
  const selfContextChange = useRef<AbortController | null>(null);
  const inboxScope = useRef<InboxScope["current"]>(null);
  const [receipt, setReceipt] = useState<AgentReceipt & { opId: string }>();
  const [feedback, setFeedback] = useState("");
  const directPrompt = useDirectRelayPrompt(setFeedback);
  const [manualHandoff, setManualHandoff] = useState(false);
  const relay = useRef<PairedRelay | null>(null);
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
    readRelay: () => relay.current,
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
    const transfer = props.connection.relayHandoff.current;
    if (transfer) {
      props.connection.relayHandoff.current = null;
      const adopted = transfer.connection;
      if (transfer.target === props.model.buildContext.projectId &&
          !adopted.controller.signal.aborted && pairingStates.has(adopted.status.state)) {
        relay.current = adopted;
        adopted.binding = { session: props.connection.session, projectId: transfer.target };
        adopted.send = relayDispatch(bindingHost, router, adopted.id);
        adopted.notify = next => relayStatus(adopted, next);
        setStatus(adopted.status);
      } else void retireRelay(adopted, props.connection.relayHandoff);
    }
    function pagehide() {
      page.current = { active: false };
      directPrompt.clear();
      void disconnect();
    }
    function pageshow() { page.current.active = true; }
    window.addEventListener("pagehide", pagehide);
    window.addEventListener("pageshow", pageshow);
    return () => {
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", pageshow);
      mounted.current = false;
      directPrompt.clear();
      const connection = relay.current;
      relay.current = null;
      const handoff = latest.current.connection.relayHandoff;
      if (connection && handoff.current?.connection !== connection) void retireRelay(connection, handoff);
      provider.current?.abort();
      provider.current = null;
      staged.current = undefined;
    };
  }, []);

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
      if (item.owner === providerOwner && lastDraft.current !== draftAtApply) return;
      setReceipt({ ...committed, opId });
      setFeedback("");
      if (item.kind === "build" && item.review) {
        setReview({ ...item.review, generation: committed.generationAfter, changed: committed.diff.changed });
      }
    };
  }

  async function disconnect() {
    const active = relay.current;
    if (!active) return;
    const { session } = latest.current.connection;
    const closed = releaseRelay(active);
    setFeedback("工作台已停止处理请求，正在撤销授权…");
    setStatus({ state: "closed" });
    const confirmed = await closed;
    if (!sessionMounted(bindingHost, session) || relay.current || changingRelay.current) return;
    if (confirmed) setFeedback("已断开连接。");
    else {
      setFeedback("");
      setStatus({ state: "error", error: closeUnconfirmed });
    }
  }

  function releaseRelay(connection: PairedRelay) {
    relay.current = null;
    const closed = retireRelay(connection, latest.current.connection.relayHandoff);
    directPrompt.clear();
    if (staged.current?.owner === connection.id) discard();
    setReceipt(current => current?.windowSessionId === connection.id ? undefined : current);
    return closed;
  }

  async function chooseRelay(authMode: AgentRelayAuthMode) {
    const active = relay.current;
    if (changingRelay.current || active?.authMode === authMode || !page.current.active || !agentRelayAvailable()) return;
    const windowState = page.current;
    const { session, relayHandoff } = latest.current.connection;
    if (active || relayHandoff.pendingClose) {
      changingRelay.current = true;
      setClosing(true);
      setFeedback("");
      try {
        const closed = await (active ? releaseRelay(active) : confirmRelayClose(relayHandoff));
        if (!sessionMounted(bindingHost, session) || page.current !== windowState) return;
        if (!closed) {
          setStatus({ state: "error", error: closeUnconfirmed });
          return;
        }
      } finally {
        changingRelay.current = false;
        if (sessionMounted(bindingHost, session)) setClosing(false);
      }
    }
    void pair(authMode);
    if (authMode === "oauth") void copyHandoff();
  }

  async function pair(authMode: AgentRelayAuthMode) {
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const { model, connection: { session } } = latest.current;
    const windowState = page.current;
    const projectId = model.buildContext.projectId;
    const connection: PairedRelay = { id, controller, authMode, status: { state: "connecting" }, close: async () => true,
      binding: { session, projectId: model.buildContext.projectId },
      send: relayDispatch(bindingHost, router, id), notify: next => relayStatus(connection, next) };
    relay.current = connection;
    const call = bindCall(bindingHost, id, { kind: "mcp" });
    const canDeliver = () => page.current === windowState && sessionMounted(bindingHost, session) && relay.current === connection &&
      !controller.signal.aborted && latest.current.model.buildContext.projectId === projectId;
    setFeedback("");
    setStatus(connection.status);
    try {
      const native = getNativeBridge();
      if (native) {
        await native.invoke("relay_start");
        call.verify();
      }
      const { buildContext } = call.verify().model;
      // A project handoff replaces the dispatch on this connection.
      connection.close = connectAgentRelay({ sessionId: id, projectId, projectTitle: buildContext.title, authMode,
        signal: controller.signal, onStatus: next => connection.notify(next),
        onDirectGrant: (token, registration) => {
          if (directPrompt.deliver(token, registration, canDeliver)) return;
          if (canDeliver()) void disconnect();
          else controller.abort();
        },
        dispatch: (...input) => connection.send(...input) });
    } catch {
      connection.notify({ state: "error", error: "无法启动工作台中继，请稍后重试。" });
    }
  }

  function relayStatus(connection: PairedRelay, next: AgentRelayStatus) {
    connection.status = next;
    if (relay.current !== connection) return;
    setStatus(next);
    if (!pairingStates.has(next.state)) void releaseRelay(connection);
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

  const pairing = pairingStates.has(status.state);
  const authMode = relay.current?.authMode;
  const relayAvailable = agentRelayAvailable();
  const materialTask = Boolean(props.model.selectionName && !requestId && !attachment.image && !attachment.positions?.length);
  const cannotSend = !task.trim() || applying;
  const workflowRoute = props.connection.runWorkflowTool ? "继续已有运行，保留图与审批策略。按我明确选的图及工程模式执行。自由工程中，纯外观或开放审美任务走独立预览，照片复刻选 photo_replica，已有壳体内装选 imported_fitout，完整可达建筑选 whole_build。仅在我要求先验收锁壳时选 shell_then_interior。需要人工批准时同时设置 humanApproval:true。严格照片保留 G0/G1/G2。用 scene_state 的守卫创建工作流，按回执串联 step，恢复或详情不足时用 get。人工审批、待决壳改动或缺少输入时请告诉我。" : "";
  const handoffText = `请为当前客户端添加 Archivox 的 Streamable HTTP MCP 服务，地址是 ${agentRelayMcpUrl}。发起 OAuth 配对，让我在授权页输入工作台显示的短码、核对工程名称与权限后授权。连接后请调用 scene_state，告诉我当前工程名称、尺寸和方块数，等我确认后再开始建造。用 domain_describe 查询获准的动作，再用 domain_call 执行。${workflowRoute}`;
  const byokSettings = settings?.kind === "byok" ? settings : undefined;
  const requestSettings = byokSettings && !editingSettings;
  const relayHelp = !agentRelayHosted && !getNativeBridge();
  async function copyHandoff() {
    const { session } = latest.current.connection;
    try {
      await navigator.clipboard.writeText(handoffText);
      if (!sessionMounted(bindingHost, session)) return;
      setManualHandoff(false);
      setFeedback("接入提示语已复制，请粘贴到你的 Agent。");
    } catch {
      if (!sessionMounted(bindingHost, session)) return;
      setManualHandoff(true);
      setFeedback("请选中接入提示语并手动复制。");
    }
  }
  async function confirmPreview(item: Preview) {
    try {
      const call = bindCall(bindingHost, item.owner, { kind: "applyPreview" });
      await dispatch(router, resolveCall(call, "edit_commit", { opId: item.commitId, previewId: item.previewId }));
    } catch (error) {
      if (staged.current === item) setFeedback(describe(error));
    }
  }

  async function confirmWorkspaceAction(action: WorkspaceAction) {
    if (action.key !== latest.current.model.scopeKey) return;
    const call = bindCall(bindingHost, providerOwner, { kind: "confirm", context: { allowImages: allowBuildingView } });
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
      <button type="button" aria-pressed={mode === "mcp"} onClick={() => setMode("mcp")}>本地 MCP</button>
      <button type="button" aria-pressed={mode === "api"} onClick={() => setMode("api")}>模型 API</button>
    </div>
    <p className="agent-scope">{props.model.selectionName ?? "请在画布或结构面板中选取范围"}</p>
    {mode === "mcp" ? <div className="agent-method">
      <strong>连接你的 Agent</strong>
      <code className="relay-address">{agentRelayMcpUrl}</code>
      <p>当前工程为 {props.model.buildContext.title}。授权允许客户端访问工程列表与已提交素材，创建或切换工程、编辑内容与推进工作流。写入范围和人工审批仍由工作台执行。</p>
      <p>两种方式的访问授权均为 4 小时，可随时断开。直连凭据须在 5 分钟内首次使用，OAuth 配对码也在 5 分钟后失效。能读取提示语、对话或剪贴板的应用和服务均可使用直连凭据，请只粘贴给信任的客户端。</p>
      {!relayAvailable && <p role="alert">请在桌面应用、同源 HTTPS 工作台或本机回环地址授权。</p>}
      <RelayState status={status} closing={closing} relayHelp={relayHelp} />
      <div className="relay-actions">
        <button className="agent-primary" type="button" disabled={!relayAvailable || closing || authMode === "direct"} onClick={() => void chooseRelay("direct")}>授权 4 小时并复制</button>
        <button type="button" disabled={!relayAvailable || closing || authMode === "oauth"} onClick={() => void chooseRelay("oauth")}>改用 OAuth 配对码</button>
        {pairing && !closing && <button type="button" onClick={() => void disconnect()}>断开连接</button>}
      </div>
      {directPrompt.delivery && <div className="relay-actions">
        {directPrompt.delivery === "fallback" && <>
          <button type="button" onClick={() => void directPrompt.copy()}>复制直连提示语</button>
          <button type="button" onClick={directPrompt.show}>显示一次</button>
          <button type="button" onClick={() => void disconnect()}>放弃直连</button>
        </>}
        <textarea ref={directPrompt.display} hidden={directPrompt.delivery !== "shown"} aria-label="直连提示语" readOnly
          onCopy={directPrompt.copyDisplayed} onBlur={directPrompt.clear} />
      </div>}
      <button type="button" onClick={() => void copyHandoff()}>复制接入提示语</button>
      {manualHandoff && <textarea aria-label="接入提示语" readOnly value={handoffText} onFocus={event => event.currentTarget.select()} />}
    </div> : <div className="agent-method">
      {editingSettings ? <ProviderSettings config={settings} onChange={saveSettings} disabled={sending} /> :
        <div className="agent-model"><strong>{byokSettings?.model}</strong>
          <small>{byokSettings?.baseUrl}</small>
          <button type="button" disabled={sending} onClick={() => setEditingSettings(true)}>模型设置</button></div>}
      {requestSettings && <form onSubmit={(e) => { e.preventDefault(); void propose(materialTask); }}>
        <label>建筑任务<textarea value={task} maxLength={4000} onChange={(e) => setTask(e.target.value)} placeholder="把选中的云杉楼梯换成深色橡木楼梯" /></label>
        {requestId && <div className="bound-request">
          <span>引用的协作请求 <code>{requestId}</code></span>
          <button type="button" disabled={sending || applying} onClick={() => { clearProviderDraftResults(); setRequestId(undefined); }}>移除请求引用</button>
        </div>}
        <ProviderAttachments attachment={attachment} onChange={setAttachment} markedPosition={props.model.markedPosition} disabled={sending} />
        <label><input type="checkbox" checked={allowBuildingView} disabled={sending} onChange={event => setAllowBuildingView(event.target.checked)} />允许模型查看建筑截图</label>
        <p>请求模型预览会提出独立改动，供你确认后提交。它将任务、所引用的请求 ID 和已添加的附件发送到上述地址，并可读取本工程方块、部件及协作请求。参考施工经你确认后会自动复核；勾选截图允许施工前、复核时各取一张。{props.connection.runWorkflowTool && " 用模型推进工作流会继续已保存的节点。新建时使用画板当前选择的图和审批策略。模型会收到节点与导引数据。勾选后还可发送每个检查节点的多张候选截图。"}</p>
        {sending ? <button type="button" onClick={() => provider.current?.abort()}>停止请求</button> :
          <>{materialTask && <button className="agent-primary" type="submit" disabled={cannotSend}
              title="只发送任务和选区材料摘要，由模型提出一对换材方块。">预览选区换材</button>}
            <fieldset><legend>实验性 · 复杂整栋推荐本地 MCP</legend>
              <button type="button" disabled={cannotSend} onClick={() => void propose()}>请求模型预览</button>
              {props.connection.runWorkflowTool && <button type="button" disabled={cannotSend} onClick={() => void advanceWorkflow()}>用模型推进工作流</button>}
            </fieldset></>}
        {workflowProgress.length > 0 && <output aria-label="模型工作流节点">{workflowProgress.join(" → ")}</output>}
      </form>}
    </div>}
    {props.connection.openPendingReview && <button type="button" onClick={props.connection.openPendingReview}>前往画板查看并批准</button>}
    {workspaceAction && workspaceAction.key === props.model.scopeKey && <article className="agent-diff" aria-label="模型操作确认">
      <strong>模型请求执行 {workspaceAction.action}</strong>
      <details><summary>查看参数</summary><pre>{JSON.stringify(workspaceAction.args, null, 2)}</pre></details>
      <button type="button" disabled={applying} onClick={() => void confirmWorkspaceAction(workspaceAction)}>确认执行</button>
      <button type="button" disabled={applying} onClick={() => setWorkspaceAction(undefined)}>放弃操作</button>
    </article>}
    {props.model.showAgentPreview !== false && preview && preview.scopeKey === previewKey(preview, props.model) && <article className="agent-diff" aria-label={previewTitle[preview.kind]}>
      <strong>{previewTitle[preview.kind]}</strong><small className="preview-source">{preview.owner === providerOwner ? "模型 API" : "本地 MCP"}</small>
      {preview.kind === "template" ? <TemplateDiff diff={preview.diff} /> : preview.kind === "build" ? <BuildDiff diff={preview.diff} /> : <>
        <code>{preview.diff.fromBlockId} → {preview.diff.toBlockId}</code>
        <p>选区 {preview.diff.inRange} 格 · 改动 {preview.diff.changed} 格 · 跳过 {preview.diff.skipped.total} 格</p>
        {!!preview.diff.examples.changed.length && <details><summary>查看方块状态</summary>{preview.diff.examples.changed.map(({ position, before, after }) =>
          <p key={[position.x,position.y,position.z].join(",")}>{position.x}, {position.y}, {position.z}<code>{before}</code><code>{after}</code></p>)}</details>}
      </>}
      <div className="agent-decision"><button type="button" disabled={applying} onClick={() => void confirmPreview(preview)}>应用改动</button>
        <button type="button" disabled={applying} onClick={discard}>放弃预览</button></div>
    </article>}
    {receipt && <div className="agent-receipt" data-op-id={receipt.opId} role="status">已应用 {receipt.diff.changed} 格 · 工程修订 {receipt.generationBefore} → {receipt.generationAfter}</div>}
    {feedback && <p className="agent-result" role="status">{feedback}</p>}
  </section>;
}

function RelayState({ status, closing, relayHelp }: { status: AgentRelayStatus; closing: boolean; relayHelp: boolean }) {
  if (closing) return <p role="status">正在撤销旧授权…</p>;
  if (status.state === "connecting") return <p role="status">正在申请授权…</p>;
  if (status.state === "waiting") {
    if (status.authMode === "oauth") return <div className="pair-code"><span>在客户端授权页输入配对码 · 截止 {relayExpiry(status.expiresAt)}</span>
      <output aria-label="配对码">{status.code}</output></div>;
    return <div><p role="status">等待客户端使用</p><p>首次使用截止 {relayExpiry(status.claimBy)}。授权到期 {relayExpiry(status.expiresAt)}。</p></div>;
  }
  if (status.state === "connected") return <div><p role="status">已连接此工程</p><p>授权到期 {relayExpiry(status.expiresAt)}。</p></div>;
  if (status.state === "reconnecting") return <div><p role="status">正在重新连接工作台中继…</p>
    <p>{status.claimBy && <>首次使用截止 {relayExpiry(status.claimBy)}。</>}当前截止时间 {relayExpiry(status.expiresAt)}。</p></div>;
  if (status.state === "error") return <p role="alert">{status.error}{relayHelp && <> 本机开发可运行 <code>pnpm relay</code> 启动中继。</>}</p>;
  return null;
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
