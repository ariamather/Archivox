import { argumentBudget, imageResult, profiles, promptTemplates, providerResultImageBytes, providerTools, resolveInvocation, validModelArguments,
  type ModelTool as ToolDefinition, type OfferedTool, type Profile, type ToolLeaf } from "../../relay/catalog.mjs";
import { imageBytes, imageCaption, matchesResult } from "../../relay/image-result.mjs";
import { isNonBlankText } from "../../../packages/core/src/workflowGeometry.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { isNamespacedBlockId } from "../../../packages/mod-resources/src/resource-values.ts";
import { ModelCorrections, ToolProtocolError, canonicalCall, correctedNativeTask, providerRecord as isRecord,
  readProviderArguments, readProviderCall, readProviderTurn, registerCallId } from "./agentProtocolCorrection.ts";
import type { WorkflowMessage } from "./agentWorkflowProvider.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import { desktopAgentProviderEvent, type DesktopAgentEvent } from "./projectStore/desktopAdapter.ts";

export type ByokProviderConfig = { kind: "byok"; baseUrl: string; model: string };
export type ProviderConfig = ByokProviderConfig | { kind: "platform" };

export type ProviderSelection = {
  blockCount: number;
  materials: readonly { blockId: string; count: number }[];
};

export type ProviderPosition = { x: number; y: number; z: number };
export type ProviderAttachment = { image?: Blob; positions?: readonly ProviderPosition[] };
export type ProviderDraft = { id: string; requestId?: string; text: string; attachment: ProviderAttachment };
export type ProviderReadTool = string;
export type ProviderOptions = {
  requestId?: string;
  attachment?: ProviderAttachment;
  allowBuildingView?: boolean;
  reviewOnly?: boolean;
  allowBuildOperations?: boolean;
  read: (name: ProviderReadTool, args: Record<string, unknown>, signal: AbortSignal,
    context: { selection: boolean; usedView: boolean }) => unknown | Promise<unknown>;
};

export type ProviderProposal = (
  | { kind: "message"; message: string }
  | { kind: "replace-material"; fromBlockId: string; toBlockId: string }
  | { kind: "workspace"; name: string; action: string; args: Record<string, unknown> }
  | { kind: "stage"; name: string; args: Record<string, unknown> }) & { desktopEvent?: DesktopAgentEvent };

type Content = string | [{ type: "text"; text: string }, { type: "image_url"; image_url: { url: string } }];
type FunctionCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ConversationMessage = { role: "user"; content: Content }
  | { role: "assistant"; content: null; tool_calls: FunctionCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type ReadCall = { kind: "read"; name: ProviderReadTool; call: FunctionCall; args: Record<string, unknown>; leaf: ToolLeaf; leafArgs: Record<string, unknown> };

type MissingArguments = { kind: "missing"; call: FunctionCall; missing: string[]; example: unknown };
const browserCredentials = new Map<string, string>();
const general = profiles.general;
export const providerImageLimit = general.attachmentBytes;
export const providerPositionLimit = general.attachmentPositions;
export const providerImageTypes = general.attachmentMimes;
const textEncoder = new TextEncoder();
const summaryBlockIdLimit = 160;
const summaryMaterialLimit = 64;
const proposalBlockIdLimit = 256;
const badReply = () => new Error("模型返回的内容不符合工作台协议。请选择支持工具调用的模型。");
const budgetError = () => new Error("模型已用尽此请求的读取次数或数据预算。请缩小任务范围后重试。");
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function bridge() {
  return typeof window === "undefined" ? undefined : getNativeBridge();
}

export function isNativeProviderHost() {
  return Boolean(bridge());
}

function providerEndpoint(baseUrl: string): URL {
  const input = baseUrl.trim();
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("请输入完整的 API 基础网址。"); }
  if (input.length > 1600 || !/^https?:\/\//iu.test(input) || /[\\?#\s]/u.test(input) || url.username || url.password) {
    throw new Error("API 基础网址不能包含账户信息、查询参数、片段或空格。");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHosts.has(url.hostname))) {
    throw new Error("远程模型服务需要 HTTPS。本机回环地址可使用 HTTP。");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "") + "/chat/completions";
  return url;
}

export function normalizeProviderConfig(baseUrl: string, model: string): ByokProviderConfig {
  return providerConfig(providerEndpoint(baseUrl), model);
}

function providerConfig(endpoint: URL, model: string): ByokProviderConfig {
  const modelId = model.trim();
  if (!isNonBlankText(modelId, 200) || /[\u0000-\u001f\u007f]/u.test(modelId)) throw new Error("请输入有效的模型标识。");
  return { kind: "byok", baseUrl: endpoint.href.slice(0, -"/chat/completions".length), model: modelId };
}

function browserCredential(endpoint: URL) {
  return browserCredentials.get(endpoint.href);
}

function providerConnection(config: ProviderConfig) {
  if (config.kind !== "byok") throw new Error("此模型模式暂未开放。");
  const endpoint = providerEndpoint(config.baseUrl);
  return { endpoint, config: providerConfig(endpoint, config.model), native: bridge() };
}

function providerSecret({ endpoint, config, native }: ReturnType<typeof providerConnection>) {
  if (native) return undefined;
  const secret = browserCredential(endpoint);
  if (!secret && !loopbackHosts.has(endpoint.hostname)) throw new Error("请在模型设置中填写本次打开工作台使用的 API Key。");
  if (secret && config.model.includes(secret)) throw new Error("请分别填写模型标识和 API Key。");
  return secret;
}

async function loopbackDenied() {
  try { return (await navigator.permissions.query({ name: "loopback-network" as PermissionName })).state === "denied"; }
  catch { return false; }
}

export async function providerCredentialStatus(baseUrl: string): Promise<boolean> {
  const endpoint = providerEndpoint(baseUrl);
  const native = bridge();
  if (!native) return Boolean(browserCredential(endpoint));
  try { return await native.invoke<boolean>("provider_credential_status", { baseUrl }); }
  catch { throw new Error("无法读取系统保存的 API Key 状态。"); }
}

export async function setProviderCredential(baseUrl: string, key: string): Promise<void> {
  const endpoint = providerEndpoint(baseUrl);
  const secret = key.trim();
  if (!/^[!-~]{1,2048}$/u.test(secret) || endpoint.href.includes(secret)) throw new Error("请输入有效的 API Key，并单独填写 API 基础网址。");
  const native = bridge();
  if (!native) { browserCredentials.set(endpoint.href, secret); return; }
  try { await native.invoke("provider_credential_set", { baseUrl, secret }); }
  catch { throw new Error("未能将 API Key 保存到系统凭据库。"); }
}

export async function clearProviderCredential(baseUrl: string): Promise<void> {
  const endpoint = providerEndpoint(baseUrl);
  const native = bridge();
  if (!native) { browserCredentials.delete(endpoint.href); return; }
  try { await native.invoke("provider_credential_delete", { baseUrl }); }
  catch { throw new Error("未能从系统凭据库删除 API Key。"); }
}

function isBlockId(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && isNamespacedBlockId(value);
}

function redact(text: string, secret: string | undefined) {
  return secret ? text.replaceAll(secret, "[已隐藏]") : text;
}

function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === "string") return value.includes(secret);
  if (Array.isArray(value)) return value.some(item => containsSecret(item, secret));
  return isRecord(value) && Object.entries(value).some(([key, item]) => key.includes(secret) || containsSecret(item, secret));
}

function prepareSelection(selection: ProviderSelection, allowEmpty: boolean): ProviderSelection {
  if (!integerInRange(selection.blockCount, allowEmpty ? 0 : 1)) {
    throw new Error("请先圈定包含方块的选区。");
  }
  const materials = selection.materials.filter(({ blockId, count }) => isBlockId(blockId, summaryBlockIdLimit) && integerInRange(count, 1, selection.blockCount))
    .sort((a, b) => b.count - a.count || a.blockId.localeCompare(b.blockId))
    .slice(0, summaryMaterialLimit)
    .map(({ blockId, count }) => ({ blockId, count }));
  if (!materials.length && selection.blockCount > 0) throw new Error("当前选区没有可用于模型请求的材料摘要。");
  return { blockCount: selection.blockCount, materials };
}

function isPosition(value: unknown): value is ProviderPosition {
  return isRecord(value) && Object.keys(value).length === 3 && [value.x, value.y, value.z].every(Number.isSafeInteger);
}

function imageDataUrl(image: Blob, signal: AbortSignal): Promise<string> {
  if (!providerImageTypes.includes(image.type) || !image.size || image.size > providerImageLimit) {
    throw new Error("参考图须为不超过 2 MB 的 PNG、JPEG、WebP 或 GIF。");
  }
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (typeof reader.result === "string" && imageBytes({ mimeType: image.type, data: reader.result.split(",")[1] },
        { mimes: providerImageTypes }, providerImageLimit)) resolve(reader.result);
      else reject(new Error("无法读取参考图。"));
    };
    reader.readAsDataURL(image);
  });
}

async function initialMessage(task: string, selection: ProviderSelection, attachment: ProviderAttachment | undefined, secret: string | undefined, signal: AbortSignal, requestId?: string): Promise<ConversationMessage> {
  const safeTask = redact(task, secret);
  const materials = selection.materials.filter(({ blockId }) => !secret || !blockId.includes(secret));
  const positions = attachment?.positions ?? [];
  if (positions.length > providerPositionLimit || !positions.every(isPosition)) throw new Error("方块标记无效。");
  if (requestId !== undefined && (!/^[A-Za-z0-9_-]{1,80}$/u.test(requestId) || secret && requestId.includes(secret))) {
    throw new Error("协作请求 ID 无效。");
  }
  const text = JSON.stringify({ task: safeTask, ...(requestId && { requestId }), selection: { blockCount: selection.blockCount, materials },
    ...(positions.length ? { markedPositions: positions } : {}),
  });
  if (!attachment?.image) return { role: "user", content: text };
  const url = await imageDataUrl(attachment.image, signal);
  if (secret && url.includes(secret)) throw new Error("请检查 API Key 后重试。");
  return { role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url } }] };
}

function parseTurn(reply: unknown, tools: Map<string, OfferedTool>, seen: Set<string>, secret?: string): ProviderProposal | { kind: "reads"; reads: ReadCall[] } | MissingArguments {
  const turn = readProviderTurn(reply, general.parallel, badReply);
  if (turn.message !== undefined) return { kind: "message", message: redact(turn.message, secret) };
  const ids = new Set<string>();
  const calls = turn.calls.map((value: unknown) => {
    const { name, raw, id } = readProviderCall(value, badReply);
    const offered = tools.get(name);
    if (!offered) throw new ToolProtocolError("schema");
    const callId = id == null ? undefined : registerCallId(id, ids, seen, value => Boolean(secret && value.includes(secret)), badReply);
    const args = readProviderArguments(raw, value => Boolean(secret && containsSecret(value, secret)), badReply);
    const parsed = parseCall(callId, offered, args, raw);
    const desktopEvent = desktopAgentProviderEvent(reply, callId);
    return desktopEvent && (parsed.kind === "stage" || parsed.kind === "workspace" || parsed.kind === "replace-material")
      ? { ...parsed, desktopEvent } : parsed;
  });
  if (calls.length === 1 && calls[0].kind !== "read") return calls[0];
  const reads = calls.filter((entry): entry is ReadCall => entry.kind === "read");
  if (reads.length !== calls.length || reads.length > 1 && reads.some(({ leaf }) => !leaf.parallel)) throw new ToolProtocolError("batch");
  if (reads.filter(({ leaf }) => imageResult(leaf.result)).length > general.imageSources) throw budgetError();
  return { kind: "reads", reads };
}

function materialProposal({ fromBlockId, toBlockId }: Record<string, unknown>): ProviderProposal {
  if (!isBlockId(fromBlockId, proposalBlockIdLimit) || !isBlockId(toBlockId, proposalBlockIdLimit)) throw badReply();
  return { kind: "replace-material", fromBlockId, toBlockId };
}

function parseCall(id: string | undefined, offered: OfferedTool, args: Record<string, unknown>, raw: string): ProviderProposal | ReadCall | MissingArguments {
  const { name } = offered.tool.function;
  const { profile, context } = offered;
  if (profile === "materialOnly") {
    if (textEncoder.encode(raw).length > argumentBudget(offered.leaf, profile) || !validModelArguments(offered, args)) throw new ToolProtocolError("schema");
    return materialProposal(args);
  }
  const resolved = resolveInvocation(name, args, { profile, context });
  if (resolved.error) {
    const { missingRequired: missing, errors, example } = resolved.error;
    if (id && resolved.leaf?.model.correctRequired && missing.length && errors.every(error => error.keyword === "required")) {
      return { kind: "missing", missing, example, call: canonicalCall(id, name, args) };
    }
    throw new ToolProtocolError("schema", errors[0]?.fieldPath);
  }
  const { leaf, args: leafArgs } = resolved;
  if (textEncoder.encode(raw).length > argumentBudget(leaf, profile)) throw new ToolProtocolError("schema");
  const kind = leaf.model.dispatch;
  if (kind === "workspace") return { kind, name, action: leaf.id, args };
  if (kind === "stage") return { kind, name, args };
  if (kind !== "execute" || id === undefined) throw badReply();
  return { kind: "read", name, call: canonicalCall(id, name, args), args, leaf, leafArgs };
}

function resultContent(value: unknown, secret: string | undefined, includeProjectId = false) {
  // Omit local identifiers from scoped read results. Coordinates, summaries and revision numbers remain useful to the model.
  const json = JSON.stringify(value, (key, field: unknown) => {
    if (key === "projectId" && !includeProjectId || key === "windowSessionId" || secret && key.includes(secret)) return undefined;
    return typeof field === "string" ? redact(field, secret) : field;
  });
  return json === undefined ? '{"error":{"code":"unavailable","message":"The scoped read returned no result."}}' : json;
}

async function readReply(response: Response) {
  const body = response.body;
  if (!body) throw badReply();
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let json = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > general.replyBytes) throw badReply();
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new ToolProtocolError("json");
    throw badReply();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const providerErrors = {
  auth: "模型服务拒绝访问。请检查 API Key 和模型权限。",
  missing: "找不到模型接口或模型。请检查 API 基础网址和模型标识。",
  quota: "模型服务限流或额度不足。请稍后重试或检查额度。",
  rejected: "模型服务拒绝此请求。请检查模型是否支持 Chat Completions 工具调用。",
  credentials: "请在模型设置中填写 API Key，或检查系统凭据库的访问权限。",
  endpoint: "模型 API 基础网址或模型标识无效。",
  network: "工作台无法连接模型服务。请检查基础网址、网络和 TLS 证书。",
  timeout: "模型服务响应超时。",
  unavailable: "原生模型请求暂不可用。请重开工作台后重试。",
};
const httpErrors = new Map([
  [401, providerErrors.auth], [403, providerErrors.auth], [404, providerErrors.missing],
  [429, providerErrors.quota], [400, providerErrors.rejected], [422, providerErrors.rejected],
]);
const nativeErrors = new Map<unknown, string>(Object.entries(providerErrors));

function providerDeadline(signal: AbortSignal, ms = general.requestMs) {
  let timeout: AbortSignal;
  let current: AbortSignal;
  function reset(duration = general.requestMs) {
    timeout = AbortSignal.timeout(duration);
    current = AbortSignal.any([signal, timeout]);
  }
  reset(ms);
  return {
    get signal() { return current; },
    reset,
    verify: () => {
      signal.throwIfAborted();
      if (timeout.aborted) throw new Error("模型服务响应超时。");
    },
  };
}

async function readWithSignal(options: ProviderOptions, turn: ReadCall, signal: AbortSignal, context: { selection: boolean; usedView: boolean }) {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    const canceled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    const result = Promise.resolve().then(() => options.read(turn.name, turn.args, signal, context));
    return await Promise.race([result, canceled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function resultWithImages(result: unknown, turn: ReadCall, secret: string | undefined) {
  const { model, result: contract } = turn.leaf;
  if (!imageResult(contract) || isRecord(result) && result.error) {
    return { content: resultContent(result, secret, model.includeProjectId), pictures: [] };
  }
  const { image, images, ...metadata } = isRecord(result) ? result : {};
  const single = contract.kind === "image";
  const payloads = single ? [image] : images;
  const pictures: ConversationMessage[] = [];
  if (matchesResult(contract.binding, turn.leafArgs, metadata) && Array.isArray(payloads) && payloads.length <= (contract.count ?? 0)) {
    for (const payload of payloads) {
      if (!isRecord(payload) || !imageBytes(payload, contract, providerResultImageBytes(contract)) ||
          secret && containsSecret(payload, secret)) break;
      pictures.push({ role: "user", content: [
        { type: "text", text: imageCaption(turn.call.id, contract) },
        { type: "image_url", image_url: { url: `data:${payload.mimeType};base64,${payload.data}` } },
      ] });
    }
    if (pictures.length === payloads.length) {
      const evidence = single ? { imageFollows: true } : { imagesFollow: pictures.length };
      return { content: resultContent({ ...metadata, ...evidence }, secret, model.includeProjectId), pictures };
    }
  }
  return { content: resultContent({ error: { code: "view_unavailable", message: "The requested image was unavailable." } }, secret), pictures: [] };
}

async function requestNative(
  native: NonNullable<ReturnType<typeof bridge>>, config: ByokProviderConfig, task: string, selection: ProviderSelection, signal: AbortSignal,
  transcript?: {
    messages: ConversationMessage[]; allowBuildingView: boolean; reviewOnly: boolean; allowBuildOperations: boolean;
  } | { workflow: { messages: WorkflowMessage[] }; allowBuildingView: boolean },
) {
  const requestId = crypto.randomUUID();
  const cancel = () => { void native.invoke("provider_cancel", { requestId }).catch(() => {}); };
  let received = false;
  try {
    await native.invoke("provider_prepare", { requestId });
    signal.addEventListener("abort", cancel, { once: true });
    signal.throwIfAborted();
    const reply = await native.invoke<unknown>("provider_propose", {
      requestId, baseUrl: config.baseUrl, model: config.model, task, selection, ...transcript,
    });
    signal.throwIfAborted();
    received = true;
    return reply;
  } catch (error) {
    signal.throwIfAborted();
    if (error === "response") throw new ToolProtocolError("protocol");
    throw new Error(nativeErrors.get(error) ?? providerErrors.unavailable);
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!received) cancel();
  }
}

function correctionMessages(messages: (WorkflowMessage | ConversationMessage)[], feedback?: string): (WorkflowMessage | ConversationMessage)[] {
  return feedback ? [...messages, { role: "user", content: feedback }] : messages;
}

async function requestBrowser(endpoint: URL, model: string, messages: (ConversationMessage | WorkflowMessage)[], tools: ToolDefinition[], systemPrompt: string, secret: string | undefined, signal: AbortSignal) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (secret) headers.Authorization = "Bearer " + secret;
  const local = loopbackHosts.has(endpoint.hostname);
  const body = { model, stream: false,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
    tools,
  };
  const init: RequestInit & { targetAddressSpace?: "loopback" } = {
    method: "POST", headers, body: JSON.stringify(body), signal, credentials: "omit", mode: "cors", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
  };
  if (local) init.targetAddressSpace = "loopback";
  let response: Response;
  try {
    response = await fetch(endpoint, init);
  } catch {
    signal.throwIfAborted();
    const denied = local && await loopbackDenied();
    signal.throwIfAborted();
    if (denied) throw new Error("浏览器禁止访问本机模型。请在本站的浏览器权限中允许回环网络访问。");
    throw new Error("浏览器无法访问模型服务。请检查基础网址、网络和服务商的 CORS 支持。");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(httpErrors.get(response.status) ?? `模型服务请求失败（HTTP ${response.status}）。`);
  }
  return readReply(response);
}

function nativeMaterialProposal(reply: unknown): ProviderProposal {
  if (!isRecord(reply)) throw badReply();
  if (reply.kind === "message" && isNonBlankText(reply.message)) {
    return { kind: "message", message: reply.message };
  }
  if (reply.kind === "replace-material") return { ...materialProposal(reply), desktopEvent: desktopAgentProviderEvent(reply, "$material") };
  throw badReply();
}

export async function requestProviderProposal(
  config: ProviderConfig, task: string, selection: ProviderSelection, signal: AbortSignal, options?: ProviderOptions,
): Promise<ProviderProposal> {
  signal.throwIfAborted();
  const connection = providerConnection(config);
  const { config: normalized, endpoint, native } = connection;
  const instruction = task.trim();
  if (!isNonBlankText(instruction, 4000)) throw new Error("请输入 1 至 4,000 字的建筑任务。");
  const summary = prepareSelection(selection, Boolean(options));
  const secret = providerSecret(connection);
  const maxReads = options?.requestId ? general.requestReads : general.reads;
  const deadline = providerDeadline(signal, options?.requestId ? general.requestLookupMs : general.requestMs);
  try {
    const corrections = new ModelCorrections();
    if (native && !options) return await corrections.request(async feedback => nativeMaterialProposal(
      await requestNative(native, normalized, correctedNativeTask(instruction, feedback), summary, deadline.signal)), badReply);
    const messages = [await initialMessage(instruction, summary, options?.attachment, secret, deadline.signal, options?.requestId)];
    const { allowBuildingView = false, reviewOnly = false, allowBuildOperations = false } = options ?? {};
    const transcript = { messages, allowBuildingView, reviewOnly, allowBuildOperations };
    const callIds = new Set<string>();
    let remaining = general.readTotalBytes;
    let remainingLarge = general.largeReadTotalBytes;
    let reads = 0;
    let chunks = 0;
    const profile = !options ? "materialOnly" : reviewOnly ? "reviewOnly" : "general";
    let selectionMayHaveBlocks = summary.blockCount > 0;
    let usedView = false;
    for (;;) {
      const advertised = providerTools(profile, { allowImages: allowBuildingView, allowBuildOperations, selection: selectionMayHaveBlocks, usedView });
      const tools = [...advertised.values()].map(({ tool }) => tool);
      deadline.signal.throwIfAborted();
      const turn = await corrections.request(async feedback => {
        const reply = native
          ? await requestNative(native, normalized, correctedNativeTask(instruction, feedback), summary, deadline.signal, transcript)
          : await requestBrowser(endpoint, normalized.model, correctionMessages(messages, feedback), tools, options ? promptTemplates.studio : promptTemplates.material, secret, deadline.signal);
        return parseTurn(reply, advertised, callIds, secret);
      }, badReply);
      deadline.signal.throwIfAborted();
      if (turn.kind === "missing") {
        corrections.consume(badReply);
        callIds.add(turn.call.id);
        const content = JSON.stringify({ error: { code: "missing_arguments", missing: turn.missing,
          example: turn.example, message: "Provide all required fields. Read scene_state and scene_context for the current guards." } });
        messages.push({ role: "assistant", content: null, tool_calls: [turn.call] }, { role: "tool", tool_call_id: turn.call.id, content });
        continue;
      }
      if (turn.kind !== "reads") return turn;
      if (!options) throw badReply();
      const batch = turn.reads;
      const uploads = batch.filter(read => read.leaf.effect === "transfer").length;
      reads += batch.length - uploads;
      if (reads > maxReads || chunks + uploads > general.transfers) throw budgetError();
      messages.push({ role: "assistant", content: null, tool_calls: batch.map(read => read.call) });
      const images: ConversationMessage[] = [];
      for (const turn of batch) {
        deadline.signal.throwIfAborted();
        const large = turn.leaf.model.largeResult;
        if (remaining <= 0 || large && remainingLarge <= 0) throw budgetError();
        callIds.add(turn.call.id);
        if (turn.leaf.effect === "transfer") {
          chunks++;
          deadline.reset();
        }
        let content: string;
        const priorImages = images.length;
        try {
          const result = await readWithSignal(options, turn, deadline.signal, { selection: selectionMayHaveBlocks, usedView });
          const selectionChange = turn.leaf.model.selectionChange;
          if (selectionChange && isRecord(result) && !result.error) selectionMayHaveBlocks = !turn.leafArgs[selectionChange.clearField];
          const formatted = resultWithImages(result, turn, secret);
          content = formatted.content;
          images.push(...formatted.pictures);
        } catch (error) {
          images.length = priorImages;
          deadline.signal.throwIfAborted();
          content = resultContent({ error: { code: "scoped_read_failed", message: error instanceof Error ? error.message.slice(0, 500) : "The scoped read failed." } }, secret);
        }
        deadline.signal.throwIfAborted();
        if (turn.leaf.model.oneShotView) usedView = true;
        const size = textEncoder.encode(content).length;
        const limit = large ? Math.min(general.largeReadBytes, remainingLarge) : Math.min(general.readBytes, remaining);
        if (size > limit) {
          images.length = priorImages;
          content = '{"error":{"code":"result_too_large","message":"Use smaller ranges or request a file download for large exports."}}';
        }
        if (large) remainingLarge -= textEncoder.encode(content).length;
        else remaining -= textEncoder.encode(content).length;
        if (remaining < 0 || remainingLarge < 0) throw budgetError();
        messages.push({ role: "tool", tool_call_id: turn.call.id, content });
      }
      messages.push(...images);
    }
  } finally {
    deadline.verify();
  }
}

export function openWorkflowModel(config: ProviderConfig, task: string, allowImages: boolean) {
  const connection = providerConnection(config);
  const { config: normalized, endpoint, native } = connection;
  const secret = providerSecret(connection);

  const offered = providerTools("workflow", { allowImages });
  const tools = [...offered.values()].map(({ tool }) => tool);
  return {
    containsSecret: (value: unknown) => Boolean(secret && containsSecret(value, secret)),
    text: (value: string) => redact(value, secret),
    json: (value: unknown) => resultContent(value, secret, true),
    offered: (name: string) => offered.get(name),
    send: async (messages: WorkflowMessage[], signal: AbortSignal) => {
      const deadline = providerDeadline(signal);
      try {
        return native
          ? await requestNative(native, normalized, task, { blockCount: 0, materials: [] }, deadline.signal, { workflow: { messages }, allowBuildingView: allowImages })
          : await requestBrowser(endpoint, normalized.model, messages, tools, promptTemplates.workflow, secret, deadline.signal);
      } finally {
        deadline.verify();
      }
    },
  };
}
