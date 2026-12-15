import { useState } from "react";
import type { RelayView } from "./useRelayConnection.ts";

function relayExpiry(at: number) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

function PairCode({ code, expiresAt }: { code: string; expiresAt: number }) {
  return <div className="pair-code">
    <span>在客户端授权页输入配对码，核对工程与权限后授权。截止 {relayExpiry(expiresAt)}</span>
    <output aria-label="配对码">{code}</output>
  </div>;
}

function OAuthStatus({ status }: Pick<RelayView, "status">) {
  switch (status.state) {
    case "discovering": return <p role="status">正在检查 Web MCP 中继…</p>;
    case "connecting": return <p role="status">正在生成配对码…</p>;
    case "closing": return <p role="status">正在撤销授权…</p>;
    case "close-error": return <p role="alert">工作台已停止处理请求，旧授权的撤销尚未确认。</p>;
    case "error": return <p role="alert">{status.error}</p>;
    case "waiting": return <PairCode {...status} />;
    case "connected": return <p role="status">已连接此工程。授权到期 {relayExpiry(status.expiresAt)}。</p>;
    case "reconnecting": return <><p role="status">正在恢复连接。当前期限 {relayExpiry(status.expiresAt)}。</p>
      {status.code && <PairCode code={status.code} expiresAt={status.expiresAt} />}</>;
    default: return null;
  }
}

const running = new Set(["connecting", "waiting", "connected", "reconnecting"]);

export function WebOAuthPanel({ view, title, pair, disconnect, retry }: {
  view: RelayView; title: string; pair: () => void; disconnect: () => void; retry: () => void;
}) {
  const [clipboardFailed, setClipboardFailed] = useState(false);
  const { address, status, detected } = view;
  const instruction = `请添加 Archivox 的 Streamable HTTP MCP 服务，地址为 ${address}。Antigravity 只填写 serverUrl，移除旧静态 Authorization 头并发起 Authenticate。请让我在授权页输入 Studio 显示的配对码、核对工程和权限后授权。连接后调用 scene_state 确认工程再施工。`;

  async function copyInfo() {
    try {
      await navigator.clipboard.writeText(instruction);
      setClipboardFailed(false);
    } catch { setClipboardFailed(true); }
  }

  return <div className="agent-method" aria-label="Web OAuth">
    <strong>Web OAuth</strong>
    <p>当前工程：{title}</p>
    {address && <code className="relay-address">{address}</code>}
    <OAuthStatus status={status} />
    <div className="relay-actions">
      {running.has(status.state) ? <button type="button" onClick={disconnect}>断开连接</button>
        : <button type="button" disabled={!detected || status.state === "closing" || status.state === "discovering"}
          onClick={status.state === "close-error" ? disconnect : pair}>
          {status.state === "close-error" ? "重试撤销" : "生成配对码"}
        </button>}
      {status.state === "error" && !detected && <button type="button" onClick={retry}>重试</button>}
      {address && <button type="button" onClick={() => void copyInfo()}>复制接入提示语</button>}
    </div>
    <p>在 Antigravity 配置此地址后发起 Authenticate。配对码有效期为 5 分钟，授权有效期为 4 小时，可随时断开。</p>
    {clipboardFailed && <textarea aria-label="接入提示语" readOnly value={instruction} onFocus={event => event.currentTarget.select()} />}
  </div>;
}
