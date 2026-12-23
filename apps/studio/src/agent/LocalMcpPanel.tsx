import { useState } from "react";
import type { RelayView } from "./useRelayConnection.ts";

const localStatus = {
  discovering: "正在检查本机 MCP 中继…",
  connecting: "正在挂载当前工程…",
  ready: "本机 MCP 已就绪",
  retrying: "正在重新连接本机 MCP 中继。可检查中继是否已启动、端口和版本是否匹配。",
  paused: "本地 MCP 已暂停。",
  "checking-occupancy": "正在核对残留租约…",
  conflict: "另一窗口正在使用本地 MCP。",
};

function LocalStatus({ status }: Pick<RelayView, "status">) {
  if (status.state === "error") return <p role="alert">{status.error}</p>;
  if (!(status.state in localStatus)) return null;
  return <p role="status">{localStatus[status.state as keyof typeof localStatus]}</p>;
}

export function LocalMcpPanel({ view, title, pause, resume, retry }: {
  view: RelayView; title: string; pause: () => void; resume: () => void; retry: () => void;
}) {
  const [copy, setCopy] = useState("");
  const { address, status, storageFailed } = view;

  async function copyAddress() {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopy("地址已复制。");
    } catch {
      setCopy("无法写入剪贴板，请选中地址复制。");
    }
  }

  return <div className="agent-method" aria-label="本地 MCP">
    <strong>本地 MCP</strong>
    <p>当前工程：{title}</p>
    {address && <code className="relay-address">{address}</code>}
    <LocalStatus status={status} />
    <div className="relay-actions">
      {address && <button type="button" onClick={() => void copyAddress()}>复制地址</button>}
      {status.state === "paused" ? <button type="button" onClick={resume}>恢复本地 MCP</button>
        : <button type="button" onClick={pause}>暂停本地 MCP</button>}
      {status.state === "conflict" && <button type="button" onClick={resume}>接入此窗口</button>}
      {(status.state === "error" || status.state === "retrying") && <button type="button" onClick={retry}>重试</button>}
    </div>
    {storageFailed && <p role="alert">无法保存本地 MCP 偏好。此设置仅对当前窗口有效。</p>}
    {copy && <p role="status">{copy}</p>}
    <p>仅在受信任的机器上启用。同机其他进程可能读取或改动工程，也能查看本机总装列表、打开和创建总装。客户端可提交总装布局，默认直接保存到本机。可在总装工作区勾选「开启布局人工审批」，逐次批准或驳回。客户端只填地址，请移除旧的 Authorization 请求头。</p>
  </div>;
}
