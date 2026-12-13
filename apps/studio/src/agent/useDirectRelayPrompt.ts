import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { agentRelayMcpUrl, type DirectRegistration } from "../agentRelay.ts";

export function relayExpiry(at: number) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" });
}

type Prompt = { text: string; current: () => boolean; claimBy: number };

export function useDirectRelayPrompt(feedback: (message: string) => void) {
  const prompt = useRef<Prompt | undefined>(undefined);
  const display = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copying = useRef<Prompt | undefined>(undefined);
  const [delivery, setDelivery] = useState<"fallback" | "shown">();

  function clear() {
    if (prompt.current) prompt.current.text = "";
    prompt.current = undefined;
    copying.current = undefined;
    clearTimeout(timer.current);
    if (display.current) display.current.value = "";
    setDelivery(undefined);
  }

  function active(entry: Prompt) {
    return prompt.current === entry && entry.current() && Date.now() < entry.claimBy;
  }

  async function copy() {
    const entry = prompt.current;
    if (!entry || !active(entry) || copying.current === entry) return;
    copying.current = entry;
    try {
      await navigator.clipboard.writeText(entry.text);
      if (!active(entry)) return;
      clear();
      feedback("直连提示语已复制，请粘贴到你信任的客户端。");
    } catch {
      if (!active(entry)) return;
      setDelivery("fallback");
      feedback("无法写入剪贴板。请重试复制，或选择显示一次。");
    } finally {
      if (copying.current === entry) copying.current = undefined;
    }
  }

  function deliver(token: string, registration: DirectRegistration, current: () => boolean) {
    const { claimBy, expiresAt } = registration;
    if (!current() || Date.now() >= claimBy) return false;
    const text = `请将 Archivox 作为当前客户端的 Streamable HTTP MCP 服务连接到 ${agentRelayMcpUrl}。此窗口的临时凭据为 ${token}。使用 HTTP Authorization 请求头，值为 Bearer 加一个空格再加该凭据，只发往上述地址。请使用客户端的会话凭据或临时配置，避免把凭据写入共享项目、命令历史、日志或回复。若当前会话无法加载新服务，请告诉我应在哪个客户端设置中配置。连接后先调用 scene_state，报告工程名称、尺寸和方块数，等我确认后再施工。首次使用截止于 ${relayExpiry(claimBy)}，授权最迟于 ${relayExpiry(expiresAt)} 到期。`;
    prompt.current = { text, claimBy, current };
    timer.current = setTimeout(clear, Math.max(0, claimBy - Date.now()));
    void copy();
    return true;
  }

  function show() {
    const entry = prompt.current;
    if (!entry || !active(entry) || copying.current === entry || !display.current) return;
    display.current.value = entry.text;
    entry.text = "";
    setDelivery("shown");
    feedback("请选中直连提示语并复制。离开文本框时会清除提示语。");
  }

  useEffect(() => {
    if (delivery === "shown") {
      display.current?.focus();
      display.current?.select();
    }
  }, [delivery]);

  function copyDisplayed(event: ClipboardEvent<HTMLTextAreaElement>) {
    const entry = prompt.current;
    event.preventDefault();
    if (entry && active(entry)) {
      event.clipboardData.setData("text/plain", event.currentTarget.value);
      feedback("直连提示语已复制，请粘贴到你信任的客户端。");
    }
    clear();
  }

  return { delivery, display, clear, copy, deliver, show, copyDisplayed };
}
