import { useRef, useState, type ReactNode } from "react";
import type { ProviderDraft } from "../agentProvider.ts";
import { buildSelectionBounds, type BuildScopeChange } from "../buildContext";
import type { BuildSelection, BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import { maxBuildRequestText, type BuildRequestCursor, type BuildRequestPage, type BuildRequestSummary } from "../buildRequests";
import { inboxPhotoTypes, validateInboxPhotos } from "../agentInboxMedia";
import type { InboxCard, InboxState } from "../agentInboxStorage";
import "./agent-panel.css";

type Props = {
  collaboration: (draft?: ProviderDraft) => ReactNode;
  workflowStatus: string;
  requests: readonly BuildRequestSummary[];
  requestError?: string;
  requestTotal?: number;
  submitRequest: (text: string, photos: readonly File[]) => Promise<void>;
  loadOlderRequests: (before: BuildRequestCursor) => Promise<BuildRequestPage>;
  inbox?: InboxState;
  finishInbox: () => Promise<void>;
  openPublish: (card: Extract<InboxCard, { kind: "publish" }>) => Promise<void>;
  buildScope: {
    reference: BuildSelection | null;
    writeRange: BuildVolume | null;
    writeMask?: ReadonlySet<string>;
    writeSuspended: boolean;
    current: BuildSelection | null;
    disabled: boolean;
    change: (change: BuildScopeChange) => void;
  };
};

function scopeCoordinates({ min, max }: BuildVolume) {
  const a = `(${min.x}, ${min.y}, ${min.z})`;
  const b = `(${max.x}, ${max.y}, ${max.z})`;
  return a === b ? a : `${a} – ${b}`;
}

function SuspendedWriteNotice({ suspended }: { suspended: boolean }) {
  return suspended ? <p role="status">写入范围超出新尺寸，已暂停写入，请重新选择或解除限制</p> : null;
}

function BuildScopeControls({ reference, writeRange, writeMask, writeSuspended, current, disabled, change }: Props["buildScope"]) {
  const referenceBounds = buildSelectionBounds(reference);
  return <fieldset className="agent-build-scope" disabled={disabled}>
    <legend>协作范围</legend>
    <dl aria-live="polite">
      <div><dt>参考范围</dt><dd>{referenceBounds ? scopeCoordinates(referenceBounds) : "未设置"}
        {reference?.kind === "blocks" && ` · ${reference.positions.length} 格`}</dd></div>
      <div><dt>写入范围</dt><dd>{writeRange ? scopeCoordinates(writeRange) : "未授权"}
        {writeMask && ` · ${writeMask.size} 格`}</dd></div>
    </dl>
    <SuspendedWriteNotice suspended={writeSuspended} />
    <div className="agent-build-scope-actions">
      <button type="button" disabled={!current} onClick={() => change({ target: "reference", selection: current })}>将选区设为参考</button>
      <button type="button" disabled={!reference} onClick={() => change({ target: "reference", selection: null })}>清除参考范围</button>
      <button type="button" disabled={!current} onClick={() => change({ target: "write", selection: current })}>锁定选区为写入范围</button>
      <button type="button" disabled={!writeRange} onClick={() => change({ target: "write", selection: null })}>解除写入限制</button>
    </div>
  </fieldset>;
}

export function AgentPanel({ collaboration, workflowStatus, buildScope, requests, requestError,
  requestTotal, submitRequest, loadOlderRequests, inbox, finishInbox, openPublish }: Props) {
  const [providerDraft, setProviderDraft] = useState<ProviderDraft>();
  const [requestText, setRequestText] = useState("");
  const [requestPhotos, setRequestPhotos] = useState<File[]>([]);
  const requestUpload = useRef<HTMLInputElement>(null);
  const [requestSaving, setRequestSaving] = useState(false);
  const [endingInbox, setEndingInbox] = useState(false);
  const [openingPublish, setOpeningPublish] = useState<string>();
  const [inboxError, setInboxError] = useState("");
  const [requestFeedback, setRequestFeedback] = useState<{ role: "alert" | "status"; text: string }>();
  const submittingRequest = useRef(false);
  const [olderRequestPage, setOlderRequestPage] = useState<BuildRequestPage>();
  const [requestPaging, setRequestPaging] = useState(false);
  const [requestPageError, setRequestPageError] = useState("");
  const visibleRequests = olderRequestPage?.requests ?? requests;
  const hasOlderRequests = olderRequestPage?.hasOlder ?? ((requestTotal ?? 0) > requests.length);

  async function saveRequest() {
    if (buildScope.disabled || submittingRequest.current || !requestText.trim()) return;
    submittingRequest.current = true;
    setRequestSaving(true);
    setRequestFeedback(undefined);
    try {
      await submitRequest(requestText, requestPhotos);
      setRequestText("");
      setRequestPhotos([]);
      setRequestFeedback({ role: "status", text: "协作请求已提交。" });
    } catch (error) {
      setRequestFeedback({ role: "alert", text: error instanceof Error ? error.message : "协作请求保存失败，请重试。" });
    } finally {
      submittingRequest.current = false;
      setRequestSaving(false);
    }
  }
  function attachRequestPhotos(files: readonly File[]) {
    if (requestSaving || !files.length) return;
    const selected = [...requestPhotos, ...files];
    try {
      validateInboxPhotos(selected);
      setRequestPhotos(selected);
      setRequestFeedback(undefined);
    } catch (error) {
      setRequestFeedback({ role: "alert", text: error instanceof Error ? error.message : "参考图片无法读取。" });
    }
  }

  async function endInbox() {
    if (endingInbox || buildScope.disabled) return;
    setEndingInbox(true);
    setInboxError("");
    try { await finishInbox(); }
    catch (error) { setInboxError(error instanceof Error ? error.message : "暂时无法结束协作。"); }
    finally { setEndingInbox(false); }
  }

  async function reviewPublish(card: Extract<InboxCard, { kind: "publish" }>) {
    if (openingPublish) return;
    setOpeningPublish(card.id);
    setInboxError("");
    try { await openPublish(card); }
    catch (error) { setInboxError(error instanceof Error ? error.message : "暂时无法打开发布确认。"); }
    finally { setOpeningPublish(undefined); }
  }
  async function showOlderRequests() {
    const before = visibleRequests[0];
    if (!before || requestPaging) return;
    setRequestPaging(true);
    setRequestPageError("");
    try { setOlderRequestPage(await loadOlderRequests(before)); }
    catch { setRequestPageError("暂时无法读取更早的协作请求。"); }
    finally { setRequestPaging(false); }
  }
  return <section className="agent-panel" aria-label="Agent 协作">
    <header className="agent-heading">
      <strong>Agent</strong>
    </header>
    <div className="agent-workflow-status">
      <strong id="agent-workflow-status-label">工作流画板连接状态</strong>
      <span role="status" aria-labelledby="agent-workflow-status-label">{workflowStatus}</span>
    </div>
    <BuildScopeControls {...buildScope} />
    {(inbox?.live || inbox?.finished || inboxError) && <div className="agent-inbox-state">
      {inbox?.finished ? <span role="status">协作已结束。提交新请求可继续。</span>
        : inbox?.live && <button type="button" className="agent-action" onClick={() => void endInbox()}
          disabled={endingInbox || requestSaving || buildScope.disabled}>结束协作</button>}
      {inboxError && <span role="alert">{inboxError}</span>}
    </div>}
    <form className="agent-request-composer" onSubmit={event => { event.preventDefault(); void saveRequest(); }}
      onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); attachRequestPhotos([...event.dataTransfer.files]); } }}>
      <textarea value={requestText} onChange={event => { setRequestText(event.target.value); setRequestFeedback(undefined); }}
        aria-label="给 Agent 的协作请求" placeholder="说明要 Agent 完成的工作…" maxLength={maxBuildRequestText}
        disabled={requestSaving || buildScope.disabled} rows={2}
        onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); attachRequestPhotos([...event.clipboardData.files]); } }} />
      {requestPhotos.length > 0 && <ul className="agent-request-files" aria-label="待提交参考图片">
        {requestPhotos.map((file, index) => <li key={index}>
          <button type="button" className="agent-chip" disabled={requestSaving} aria-label={"移除参考图 " + file.name}
            onClick={() => setRequestPhotos(photos => photos.filter((_, position) => index !== position))}>
            {file.name} <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </li>)}
      </ul>}
      <div className="agent-request-actions">
        {requestFeedback && <span role={requestFeedback.role}>{requestFeedback.text}</span>}
        <input type="file" ref={requestUpload} hidden multiple accept={inboxPhotoTypes.join(",")} aria-label="协作请求参考图片"
          onChange={event => { attachRequestPhotos([...event.currentTarget.files ?? []]); event.currentTarget.value = ""; }} />
        <button className="agent-request-attach" type="button" disabled={requestSaving || buildScope.disabled}
          onClick={() => requestUpload.current?.click()}>添加协作参考图</button>
        <button type="submit" disabled={requestSaving || buildScope.disabled || !requestText.trim()}>提交协作请求</button>
      </div>
    </form>
    {Boolean(inbox?.cards.length) && <ul className="agent-request-list" aria-label="Agent 动态">
      {inbox?.cards.map(card => <li className="agent-list-item" key={card.id}>
        {card.kind === "update" ? <>
          <p>{card.text}</p>
          {card.next.length > 0 && <ul>{card.next.map((step, index) => <li key={index}>{step}</li>)}</ul>}
        </> : <>
          <strong>发布建议 · {card.name}</strong>
          {card.reason && <p>{card.reason}</p>}
          <button type="button" className="agent-action" disabled={Boolean(openingPublish)}
            onClick={() => void reviewPublish(card)}>打开发布确认</button>
        </>}
      </li>)}
    </ul>}
    {(visibleRequests.length > 0 || requestError) && <ul className="agent-request-list" aria-label="已提交的协作请求">
      {requestError && <li className="agent-feedback" role="alert">{requestError}</li>}
      {visibleRequests.map(request => <li className="agent-list-item" key={request.id}>
        <p>{request.text}</p>
        {request.referenceCells > 0 && <small>参考标记 {request.referenceCells.toLocaleString()} 格</small>}
        {Boolean(request.photoCount) && <small>参考图片 {request.photoCount} 张</small>}
        <small>{request.completedAt ? "已完成" : request.cancelledAt ? "已撤回" : request.readAt ? "Agent 已读" : "待 Agent 读取"}</small>
        <code className="agent-request-id" aria-label="请求 ID">{request.id}</code>
        <button type="button" className="agent-action" onClick={() => setProviderDraft({
          id: crypto.randomUUID(), requestId: request.id, text: request.text, attachment: {},
        })}>用此请求询问模型</button>
      </li>)}
    </ul>}
    {(hasOlderRequests || olderRequestPage || requestPageError) && <div className="agent-request-pager">
      {requestPageError && <span className="agent-feedback" role="alert">{requestPageError}</span>}
      {olderRequestPage && <button type="button" className="agent-action" disabled={requestPaging} onClick={() => {
        setRequestPageError(""); setOlderRequestPage(undefined);
      }}>返回最近请求</button>}
      {hasOlderRequests && <button type="button" className="agent-action" disabled={requestPaging || buildScope.disabled}
        onClick={() => void showOlderRequests()}>查看更早的请求</button>}
    </div>}
    {collaboration(providerDraft)}
  </section>;
}
