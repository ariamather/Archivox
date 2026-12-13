import { RelayResultDelivery, relayToolError, type RetainDeliveryCheck } from "./agentRelayDelivery.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import { awaitCapture, captureDeadline, captureSignal, captureStopped, checkCapture } from "./agentCapture.ts";

export const agentRelayHosted = typeof document !== "undefined" && document.querySelector('meta[name="voxel-relay"]')?.getAttribute("content") === "same-origin";
const relayBase = agentRelayHosted ? location.origin : "http://127.0.0.1:4189";
export const agentRelayMcpUrl = `${relayBase}/mcp`;

export function agentRelayAvailable() {
  const { protocol, hostname } = location;
  if (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return true;
  if (protocol === "https:" && agentRelayHosted) return true;
  return Boolean(getNativeBridge()) && (protocol === "tauri:" && hostname === "localhost" ||
    protocol === "https:" && hostname === "tauri.localhost");
}

export type AgentRelayDispatch = (name: unknown, args: unknown, signal: AbortSignal, retain?: RetainDeliveryCheck) => Promise<unknown>;
export type AgentRelayAuthMode = "direct" | "oauth";
type OAuthRegistration = { authMode: "oauth"; code: string; expiresAt: number };
export type DirectRegistration = { authMode: "direct"; claimBy: number; expiresAt: number };
type Registration = OAuthRegistration | DirectRegistration;

export type AgentRelayStatus =
  | { state: "connecting" | "closed" }
  | ({ state: "waiting" } & Registration)
  | { state: "connected"; expiresAt: number }
  | { state: "reconnecting"; expiresAt: number; claimBy?: number }
  | { state: "error"; error: string };

interface RelayOptions {
  sessionId: string;
  projectId: string;
  projectTitle: string;
  authMode: AgentRelayAuthMode;
  dispatch: AgentRelayDispatch;
  onStatus: (status: AgentRelayStatus) => void;
  onDirectGrant: (token: string, registration: DirectRegistration) => void;
  signal?: AbortSignal;
}

interface Call {
  id: string;
  name: unknown;
  args: unknown;
}

interface Poll {
  status: "waiting" | "connected";
  expiresAt?: number;
  call?: Call;
  startBy?: number;
  finishBy?: number;
}

type PendingCall = {
  delivery: RelayResultDelivery;
  result: Promise<unknown>;
  sending: boolean;
  signal: AbortSignal;
  dispose?: () => void;
};
type CancelledCall = { finishBy: number; retryRead: boolean };
type CallEntry = PendingCall | CancelledCall | null;
type RenderDeadline = ReturnType<typeof captureDeadline> & { at: number };

function futureDeadline(at?: number): at is number {
  return typeof at === "number" && Number.isFinite(at) && Date.now() < at;
}

function disposableCall(entry: CallEntry) {
  if (entry === null) return true;
  if ("finishBy" in entry) return !futureDeadline(entry.finishBy);
  return !entry.sending && !entry.dispose;
}

const requestTimeout = (ms: number, signal?: AbortSignal) => signal
  ? captureSignal(signal, AbortSignal.timeout(ms))
  : AbortSignal.timeout(ms);

class RelayResponseError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(`Studio 中继请求失败（${status}）。`);
  }
}

async function request(path: string, body: object, signal?: AbortSignal, keepalive = false, headers?: Record<string, string>) {
  const payload = JSON.stringify(body);
  checkCapture(signal);
  const response = await fetch(`${relayBase}/studio/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: payload,
    cache: "no-store",
    redirect: "error",
    signal,
    keepalive,
  });
  if (!response.ok) {
    const conflict = response.status === 409 ? await response.json().catch(() => null) : null;
    signal?.throwIfAborted();
    throw new RelayResponseError(response.status, conflict?.error);
  }
  return response;
}

export function connectAgentRelay(options: RelayOptions): () => Promise<boolean> {
  const { sessionId, projectId, projectTitle, authMode, dispatch, onStatus, onDirectGrant, signal } = options;
  const lease = crypto.randomUUID();
  const stopped = new AbortController();
  let renderLease: ReturnType<typeof captureDeadline> | undefined;
  // A null entry acknowledges a call without retaining its result promise.
  const calls = new Map<string, CallEntry>();
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let wakePoll: (() => void) | undefined;
  let registrationRequest: Promise<void> | undefined;
  let registrationFinished = false;
  let closeRequest: Promise<boolean> | undefined;
  let closeConfirmed = false;
  let grantExpiresAt: number | undefined;
  let directExpiresAt: number | undefined;
  let lastState: AgentRelayStatus["state"] = "connecting";
  const retryHelp = authMode === "oauth" ? "请重新生成配对码。" : "请重新授权直连。";

  function tell(status: AgentRelayStatus) {
    lastState = status.state;
    onStatus(status);
  }

  async function requestClose(registrationFinished: boolean) {
    try {
      return (await request("close", { lease }, requestTimeout(4_000), true)).status === 204;
    } catch (error) {
      return registrationFinished && error instanceof RelayResponseError && error.status === 410;
    }
  }

  function revokeLease(): Promise<boolean> {
    const pendingRegistration = registrationRequest;
    if (closeConfirmed || !pendingRegistration) return Promise.resolve(true);
    closeRequest ??= (async () => {
      // Send immediately for pagehide. If it raced ahead of registration, close again afterward.
      const finished = registrationFinished;
      closeConfirmed = await requestClose(finished);
      if (!closeConfirmed && !finished) {
        await pendingRegistration;
        closeConfirmed = await requestClose(true);
      }
      return closeConfirmed;
    })().finally(() => { closeRequest = undefined; });
    return closeRequest;
  }

  function stop(status: AgentRelayStatus, revoke = false) {
    if (stopped.signal.aborted) return;
    clearTimeout(expiry);
    stopped.abort();
    clearCalls();
    wakePoll?.();
    signal?.removeEventListener("abort", close);
    window.removeEventListener("pagehide", close);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (revoke) void revokeLease();
    else closeConfirmed = true;
    tell(status);
  }

  function close() {
    stop({ state: "closed" }, true);
    return revokeLease();
  }

  function checkStopped() {
    const deadline = grantExpiresAt ?? directExpiresAt;
    if (deadline !== undefined && Date.now() >= deadline) {
      stop({ state: "error", error: `连接授权已到期。${retryHelp}` });
    }
    return stopped.signal.aborted;
  }

  function onVisibilityChange() {
    if (document.visibilityState === "visible" && !checkStopped()) wakePoll?.();
  }

  function scheduleExpiry(at: number, action: () => void) {
    clearTimeout(expiry);
    expiry = setTimeout(action, Math.max(0, at - Date.now()));
  }

  function waitToPoll(delay: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(wake, delay);
      function wake() {
        clearTimeout(timer);
        wakePoll = undefined;
        resolve();
      }
      wakePoll = wake;
    });
  }

  async function sendResult(call: Call, signal: AbortSignal, delivery: RelayResultDelivery, startBy?: number) {
    const result = await Promise.resolve().then(() => {
      if (checkStopped()) return null;
      // A response may have arrived while the browser was suspended.
      if (startBy !== undefined && !futureDeadline(startBy)) {
        return { error: { code: "studio_timeout", message: "工作台工具调用已超时。" } };
      }
      checkCapture(signal);
      return dispatch(call.name, call.args, signal, delivery.retain);
    }).catch(relayToolError);
    return result ?? null;
  }

  function acknowledge(id: string, entry: PendingCall) {
    entry.dispose?.();
    if (!stopped.signal.aborted) calls.set(id, null);
  }

  function cancelAttempt(call: Call, entry: PendingCall, deadline: RenderDeadline) {
    entry.dispose?.();
    if (calls.get(call.id) !== entry) return;
    // A local lease lapse can precede receipt of a timely renewal. Only reads may restart on redelivery.
    const retryRead = !deadline.signal.aborted && call.name === "scene_render" &&
      (call.args as { download?: unknown } | null)?.download !== true;
    calls.set(call.id, { finishBy: deadline.at, retryRead });
  }

  function clearCalls() {
    renderLease?.dispose();
    for (const entry of calls.values()) releaseCall(entry);
    calls.clear();
  }

  function releaseCall(entry: CallEntry) {
    if (entry && "result" in entry) entry.dispose?.();
  }

  function startCall(call: Call, startBy?: number, finishBy?: number) {
    const deadline = finishBy === undefined ? undefined : { at: finishBy, ...captureDeadline(finishBy) };
    const signal = deadline ? renderSignal(deadline.signal) : stopped.signal;
    const delivery = new RelayResultDelivery();
    const entry: PendingCall = { delivery, result: sendResult(call, signal, delivery, startBy), sending: false, signal };
    calls.set(call.id, entry);
    watchDeadline(call, entry, deadline);
    return entry;
  }

  function refreshRenderLease(response: Response) {
    const until = Number(response.headers.get("X-Voxel-Lease-Until"));
    if (!Number.isSafeInteger(until) || until <= 0) return;
    if (renderLease?.renew(until)) return;
    renderLease?.dispose();
    renderLease = captureDeadline(until, "工作台中继连接已超时。");
  }

  function renderSignal(deadline: AbortSignal) {
    return captureSignal(captureSignal(deadline, renderLease?.signal), stopped.signal)!;
  }

  function watchDeadline(call: Call, entry: PendingCall, deadline?: RenderDeadline) {
    if (!deadline) return;
    const abort = () => cancelAttempt(call, entry, deadline);
    entry.signal.addEventListener("abort", abort, { once: true });
    entry.dispose = () => {
      entry.signal.removeEventListener("abort", abort);
      deadline.dispose();
    };
    if (entry.signal.aborted) abort();
  }

  function canRetry(entry: CancelledCall, startBy?: number) {
    return entry.retryRead && futureDeadline(entry.finishBy) && futureDeadline(startBy) &&
      renderLease !== undefined && !captureStopped(renderLease.signal);
  }

  function attemptForDelivery(call: Call, startBy?: number, finishBy?: number) {
    const entry = calls.get(call.id);
    if (entry === null) return;
    if (entry === undefined) return startCall(call, startBy, finishBy);
    if ("result" in entry) return entry;
    if (canRetry(entry, startBy)) return startCall(call, startBy, entry.finishBy);
  }

  function handleCall(call: Call, startBy?: number, finishBy?: number) {
    const entry = attemptForDelivery(call, startBy, finishBy);
    if (!entry || entry.sending) return;
    entry.sending = true;
    void answer(call.id, entry);
  }

  function canAnswer(id: string, entry: PendingCall) {
    checkStopped();
    return calls.get(id) === entry && !captureStopped(entry.signal);
  }

  async function postResult(id: string, value: unknown, signal: AbortSignal, headers: Record<string, string>) {
    const response = await request("result", { lease, id, result: value }, requestTimeout(45_000, signal), false, headers);
    if (response.status !== 204) throw new RelayResponseError(response.status);
  }

  async function answer(id: string, entry: PendingCall) {
    try {
      let value = await awaitCapture(entry.result, entry.signal).catch(() => null);
      const headers = { "X-Voxel-Lease": lease, "X-Voxel-Call": id };
      for (let retry = 0; retry < 3; retry++) {
        try {
          const checked = await entry.delivery.forPost(value);
          if (!canAnswer(id, entry)) return;
          await postResult(id, checked, entry.signal, headers);
          acknowledge(id, entry);
          return;
        } catch (error) {
          if (error instanceof RelayResponseError && error.status === 413) {
            value = { error: { code: "result_too_large", message: "This tool result exceeded the relay transfer limit. Export to a file for the complete build." } };
            continue;
          }
          await awaitCapture(new Promise<void>(resolve => setTimeout(resolve, 250 * (retry + 1))), entry.signal).catch(() => {});
        }
      }
    } finally {
      entry.sending = false;
    }
  }

  function pruneCalls() {
    if (calls.size <= 128) return;
    const completed = [...calls].find(([, entry]) => disposableCall(entry));
    if (completed) calls.delete(completed[0]);
  }

  async function poll(registration: Registration) {
    let delay = 500;
    try {
      while (!checkStopped()) {
        let item: Poll;
        try {
          const response = await request("poll", { lease }, requestTimeout(12_000, stopped.signal));
          refreshRenderLease(response);
          item = await response.json() as Poll;
        } catch (error) {
          if (checkStopped()) return;
          if (error instanceof RelayResponseError) {
            if (error.status === 410) {
              stop({ state: "error", error: `工作台配对已结束。${retryHelp}` });
              return;
            }
            if (error.status < 500 && !(error.status === 409 && error.code === "poll_in_progress")) throw error;
          }
          if (lastState !== "reconnecting") {
            const claimBy = grantExpiresAt === undefined && registration.authMode === "direct" ? registration.claimBy : undefined;
            tell({ state: "reconnecting", expiresAt: grantExpiresAt ?? registration.expiresAt, claimBy });
          }
          if (checkStopped()) return;
          await waitToPoll(delay);
          delay = Math.min(5_000, delay * 2);
          continue;
        }
        if (checkStopped()) return;
        delay = 500;
        if (item.status === "connected") {
          if (grantExpiresAt === undefined) {
            const expiresAt = registration.authMode === "direct" ? registration.expiresAt : item.expiresAt;
            if (expiresAt === undefined || !Number.isFinite(expiresAt)) throw new Error("Missing grant expiry");
            grantExpiresAt = expiresAt;
            if (checkStopped()) return;
            scheduleExpiry(grantExpiresAt, checkStopped);
          }
          if (lastState !== "connected") tell({ state: "connected", expiresAt: grantExpiresAt });
        } else if (grantExpiresAt === undefined && lastState !== "waiting") {
          tell({ state: "waiting", ...registration });
        }
        if (grantExpiresAt !== undefined && item.call && !checkStopped()) handleCall(item.call, item.startBy, item.finishBy);
        pruneCalls();
      }
    } catch {
      stop({ state: "error", error: `与工作台中继的连接已断开。${retryHelp}` }, true);
    }
  }

  function startPolling(registration: Registration) {
    // Let the same poll confirm expiry. Authorization may already have completed.
    const waitingUntil = registration.authMode === "direct" ? registration.claimBy : registration.expiresAt;
    scheduleExpiry(waitingUntil, () => wakePoll?.());
    tell({ state: "waiting", ...registration });
    void poll(registration);
  }

  async function register() {
    try {
      // Local dispatch stops immediately, but the registration outcome is still needed to close the lease.
      const response = await request("connect", { lease, sessionId, projectId, projectTitle, authMode }, requestTimeout(5_000));
      if (checkStopped()) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      if (response.status !== 201) throw new Error("Invalid registration status");
      const data = await response.json();
      if (checkStopped()) return;
      if (!Number.isSafeInteger(data?.expiresAt)) throw new Error("Invalid registration");
      if (authMode === "direct") {
        if ((data.authMode === undefined || data.authMode === "oauth") && typeof data.code === "string") {
          stop({ state: "error", error: "当前中继版本只支持 OAuth。请选择「改用 OAuth 配对码」或更新中继。" }, true);
          return;
        }
        if (data.authMode !== "direct" || "code" in data || !Number.isSafeInteger(data.claimBy) ||
            data.claimBy <= Date.now() || data.claimBy >= data.expiresAt ||
            typeof data.accessToken !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(data.accessToken)) {
          throw new Error("Invalid direct registration");
        }
        directExpiresAt = data.expiresAt;
        const registration: DirectRegistration = { authMode, expiresAt: data.expiresAt, claimBy: data.claimBy };
        startPolling(registration);
        onDirectGrant(data.accessToken, registration);
      } else {
        if ((data.authMode !== undefined && data.authMode !== "oauth") || "accessToken" in data ||
            typeof data.code !== "string" || !/^[0-9A-F]{5}-[0-9A-F]{5}$/.test(data.code)) {
          throw new Error("Invalid OAuth registration");
        }
        startPolling({ authMode, code: data.code, expiresAt: data.expiresAt });
      }
    } catch {
      stop({ state: "error", error: "未收到有效的中继授权。工作台已停止处理请求。" }, true);
    } finally {
      registrationFinished = true;
    }
  }

  if (!signal?.aborted && agentRelayAvailable()) {
    signal?.addEventListener("abort", close, { once: true });
    window.addEventListener("pagehide", close);
    document.addEventListener("visibilitychange", onVisibilityChange);
    registrationRequest = register();
  }
  return close;
}
