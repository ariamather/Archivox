import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  clearProviderCredential, isNativeProviderHost, normalizeProviderConfig, providerCredentialStatus,
  setProviderCredential, type ProviderConfig,
} from "./agentProvider.ts";
import "./provider-settings.css";

type Props = {
  config?: ProviderConfig;
  onChange: (config: ProviderConfig) => void;
  disabled?: boolean;
};

export function ProviderSettings({ config, onChange, disabled = false }: Props) {
  const savedUrl = config?.kind === "byok" ? config.baseUrl : "";
  const savedModel = config?.kind === "byok" ? config.model : "";
  const [baseUrl, setBaseUrl] = useState(savedUrl);
  const [model, setModel] = useState(savedModel);
  const [secret, setSecret] = useState("");
  const [credential, setCredential] = useState(false);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const credentialCheck = useRef(0);
  const feedbackId = useId();
  const native = isNativeProviderHost();

  useEffect(() => {
    setBaseUrl(savedUrl);
    setModel(savedModel);
    setSecret("");
  }, [savedUrl, savedModel]);

  useEffect(() => {
    const check = ++credentialCheck.current;
    setCredential(false);
    if (savedUrl) void providerCredentialStatus(savedUrl).then((value) => {
      if (credentialCheck.current === check) setCredential(value);
    }).catch((error: Error) => {
      if (credentialCheck.current === check) setFeedback(error.message);
    });
    return () => { credentialCheck.current++; };
  }, [savedUrl]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
    setWorking(true);
    setFeedback("");
    try {
      const next = normalizeProviderConfig(baseUrl, model);
      const key = secret.trim();
      if (key && next.model.includes(key)) throw new Error("请分别填写模型标识和 API Key。");
      if (key) await setProviderCredential(next.baseUrl, key);
      const present = key ? true : await providerCredentialStatus(next.baseUrl);
      credentialCheck.current++;
      onChange(next);
      setBaseUrl(next.baseUrl);
      setModel(next.model);
      setCredential(present);
      setSecret("");
      setFeedback("模型设置已保存。");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "无法保存模型设置。");
    } finally { setWorking(false); }
  }

  async function clear() {
    setWorking(true);
    setFeedback("");
    try {
      await clearProviderCredential(savedUrl);
      credentialCheck.current++;
      setSecret("");
      setCredential(false);
      setFeedback("已清除 API Key。");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "无法清除 API Key。");
    } finally { setWorking(false); }
  }

  return <form className="provider-settings" aria-label="模型设置" aria-describedby={feedbackId} onSubmit={(event) => void save(event)}>
    <fieldset disabled={disabled || working}>
      <legend>模型设置</legend>
      <label>模式
        <select defaultValue="byok">
          <option value="byok">自带 API</option>
          <option value="platform" disabled>平台服务（预留）</option>
        </select>
      </label>
      <label>API 基础网址
        <input type="url" required maxLength={1600} placeholder="https://服务商域名/v1" autoComplete="off" spellCheck={false} value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
      </label>
      <label>模型标识
        <input required maxLength={200} autoComplete="off" spellCheck={false} value={model} onChange={(event) => setModel(event.target.value)} />
      </label>
      <label>API Key
        <input type="password" maxLength={2048} autoComplete="off" spellCheck={false} placeholder={credential && baseUrl === savedUrl ? "已配置，留空保留" : "本机服务可留空"} value={secret} onChange={(event) => setSecret(event.target.value)} />
      </label>
      <p className="provider-settings-note">{native ? "API Key 保存在系统凭据库中，按模型服务地址分别保存。" : "API Key 仅在当前页面使用。浏览器直连需要服务商允许跨域请求，连接本机模型时可能要求回环网络权限。"} 本机回环服务可留空 Key。模型请求可读取工程概况、参考位置及本工程任意区域的方块，表单会显示随请求发送的附件。</p>
      <div className="provider-settings-actions">
        <button type="submit">保存模型设置</button>
        {credential && baseUrl === savedUrl && <button type="button" onClick={() => void clear()}>清除 API Key</button>}
      </div>
      <p id={feedbackId} className="provider-settings-feedback" role="status">{feedback}</p>
    </fieldset>
  </form>;
}
