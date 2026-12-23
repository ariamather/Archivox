import { awaitCapture } from "./agentCapture.ts";
import { isRenderInvocation } from "../../relay/catalog.mjs";
import { createRelayCalls, futureDeadline, type AgentRelayDispatch, type RelayCall } from "./agentRelayCalls.ts";
import { RelayProtocolError, type RelayEndpoint, type RelayMode } from "./agentRelayEndpoint.ts";
import { readDesktopAgentEvent, type DesktopAgentEvent } from "./projectStore/desktopAdapter.ts";

export type { AgentRelayDispatch } from "./agentRelayCalls.ts";
export type RelayClose = (() => Promise<boolean>) & { wake?: () => void };
export type RelayOccupancy = { id: string; retryAt: number };
export type AgentRelayStatus =
  | { state: "connecting" | "closed" | "retrying" | "lost" }
  | { state: "ready"; leaseUntil: number }
  | { state: "waiting"; code: string; expiresAt: number }
  | { state: "connected"; expiresAt: number }
  | { state: "reconnecting"; expiresAt: number; code?: string }
  | { state: "occupied"; occupancy?: RelayOccupancy }
  | { state: "error"; error: string; retryable?: boolean };

type ProjectBinding = { projectId: string; projectTitle: string };
type Registration = { mode: "local"; status: "connected"; leaseUntil: number } |
  { mode: "oauth"; code: string; expiresAt: number };
type Poll = { status: "connected" | "waiting"; expiresAt?: number; call?: RelayCall; startBy?: number; finishBy?: number };
type RelayOptions = ProjectBinding & {
  endpoint: RelayEndpoint;
  expectedMode: RelayMode;
  sessionId: string;
  recheckOccupancyId?: string;
  readBinding: () => ProjectBinding;
  dispatch: AgentRelayDispatch;
  onStatus: (status: AgentRelayStatus) => void;
  onLocalRegistered?: () => void;
  onTransferComplete?: () => void;
  signal: AbortSignal;
};

function invalidResponse() {
  return new RelayProtocolError("中继响应与 Studio 协议不匹配，请检查版本与工程绑定。");
}

function parseRegistration(data: Registration, mode: RelayMode) {
  if (!data || data.mode !== mode || Object.keys(data).length !== 3) throw invalidResponse();
  if (data.mode === "local" && data.status === "connected" && futureDeadline(data.leaseUntil)) return data;
  if (data.mode === "oauth" && /^[0-9A-F]{5}-[0-9A-F]{5}$/.test(data.code) && futureDeadline(data.expiresAt)) return data;
  throw invalidResponse();
}

function retryablePoll(status: number, code?: string) {
  return status >= 500 || status === 429 || status === 409 && code === "poll_in_progress";
}

function parseOccupancy(data: { occupancyId?: unknown; retryAfterMs?: unknown }): RelayOccupancy | undefined {
  const { occupancyId, retryAfterMs } = data;
  if (typeof occupancyId === "string" && /^[a-f0-9-]{36}$/i.test(occupancyId) &&
      typeof retryAfterMs === "number" && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 && retryAfterMs <= 35_000) {
    return { id: occupancyId, retryAt: Date.now() + retryAfterMs };
  }
}

function statusError(error: unknown, mode: RelayMode): AgentRelayStatus {
  if (error instanceof RelayProtocolError) return { state: "error", error: error.message };
  return mode === "local" ? { state: "lost" }
    : { state: "error", error: "中继连接已结束，请重新生成配对码。", retryable: true };
}

function positiveTimestamp(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0;
}

function verifyPoll(item: Poll, mode: RelayMode, until: number) {
  if (!item || !positiveTimestamp(until)) throw invalidResponse();
  if (mode === "local" && (item.status !== "connected" || "expiresAt" in item)) throw invalidResponse();
  if (mode === "oauth" && item.status !== "waiting" && item.status !== "connected") throw invalidResponse();
  if (item.call && (typeof item.call.id !== "string" || !Number.isSafeInteger(item.startBy) ||
      isRenderInvocation(item.call.name, item.call.args) && !Number.isSafeInteger(item.finishBy))) throw invalidResponse();
  const invocation = item.call?.args as { domain?: unknown; action?: unknown } | undefined;
  if (item.call?.name === "domain_call" && invocation?.domain === "site" && invocation.action === "propose" &&
      (!positiveTimestamp(item.startBy) || !positiveTimestamp(item.finishBy) || item.startBy > until || item.startBy > item.finishBy)) {
    throw invalidResponse();
  }
}

function postStudio(endpoint: RelayEndpoint, path: string, body: object, signal: AbortSignal,
  headers?: Record<string, string>, keepalive = false) {
  signal.throwIfAborted();
  return fetch(`${endpoint.base}/studio/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    cache: "no-store", redirect: "error", signal, keepalive,
  });
}

const nativeDeliveries = new WeakMap<Response, DesktopAgentEvent>();

async function postNativeStudio(native: NonNullable<RelayEndpoint["native"]>, path: string, body: object, signal: AbortSignal) {
  signal.throwIfAborted();
  const reply = await awaitCapture(native.invoke<{ status: number; body: unknown; leaseUntil: number | null; event: unknown }>(
    "library_records", { request: { version: 3, op: "desktopAgentRelay", path, body } }), signal);
  const response = new Response(reply.status === 204 ? null : JSON.stringify(reply.body), {
    status: reply.status, headers: reply.leaseUntil === null ? undefined : { "X-Voxel-Lease-Until": String(reply.leaseUntil) },
  });
  const event = readDesktopAgentEvent(reply.event);
  if (event) nativeDeliveries.set(response, event);
  return response;
}

export function connectAgentRelay(options: RelayOptions): RelayClose {
  const { endpoint, expectedMode, sessionId, recheckOccupancyId, signal } = options;
  const lease = crypto.randomUUID();
  const stopped = new AbortController();
  const life = stopped.signal;
  let leaseUntil = 0;
  let grantExpiresAt: number | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let wakePoll: (() => void) | undefined;
  let inFlightPoll: AbortController | undefined;
  let switchPost: Promise<void> | undefined;
  let releaseSwitchPost: (() => void) | undefined;
  let registrationFinished = false;
  let registrationRejected = false;
  let registrationRequest: Promise<void> | undefined;
  let closeRequest: Promise<boolean> | undefined;
  let closeConfirmed = false;
  let awaitingNewBinding = false;
  let serverBinding = { projectId: options.projectId, projectTitle: options.projectTitle };
  const calls = createRelayCalls({
    signal: life, dispatch: options.dispatch, post: postResult,
    onLost: () => finish(statusError(undefined, expectedMode)),
    validateTransfer, confirmTransfer,
  });

  function request(path: string, body: object, timeout: number, owner?: AbortSignal, headers?: Record<string, string>) {
    const clock = AbortSignal.timeout(timeout);
    const requestSignal = owner ? AbortSignal.any([owner, clock]) : clock;
    const requestBody = { lease, ...body };
    return endpoint.native && path !== "result" ? postNativeStudio(endpoint.native, path, requestBody, requestSignal) :
      postStudio(endpoint, path, requestBody, requestSignal, headers, path === "close");
  }

  async function requestClose(finished: boolean) {
    try {
      const response = await request("close", {}, 4_000);
      void response.body?.cancel().catch(() => {});
      const { status } = response;
      return status === 204 || (status === 410 && finished);
    } catch {
      return false;
    }
  }

  function revokeLease(): Promise<boolean> {
    if (closeConfirmed || registrationRejected || !registrationRequest) return Promise.resolve(true);
    closeRequest ??= revoke().finally(() => { closeRequest = undefined; });
    return closeRequest;
  }

  async function revoke() {
    const finished = registrationFinished;
    const closed = await requestClose(finished);
    // The native bridge can record a successful connect after an early HTTP close.
    if (!finished && (!closed || endpoint.native)) {
      await registrationRequest;
      closeConfirmed = registrationRejected || await requestClose(true);
    } else closeConfirmed = closed;
    return closeConfirmed;
  }

  function finish(status: AgentRelayStatus) {
    if (life.aborted) return;
    stopped.abort();
    clearTimeout(expiry);
    wakePoll?.();
    releaseSwitchPost?.();
    calls.clear();
    signal.removeEventListener("abort", close);
    window.removeEventListener("online", wake);
    document.removeEventListener("visibilitychange", wakeVisible);
    options.onStatus(status);
  }

  function close() {
    finish({ state: "closed" });
    return revokeLease();
  }

  function checkExpiry() {
    const deadline = expectedMode === "local" ? leaseUntil : grantExpiresAt;
    if (deadline && Date.now() >= deadline) {
      finish(expectedMode === "local" ? { state: "lost" }
        : { state: "error", error: "连接授权已到期，请重新生成配对码。", retryable: true });
    }
    return life.aborted;
  }

  function scheduleExpiry(until: number) {
    clearTimeout(expiry);
    expiry = setTimeout(checkExpiry, Math.max(0, until - Date.now()));
  }

  function wake() {
    if (!checkExpiry()) wakePoll?.();
  }

  function wakeVisible() {
    if (document.visibilityState === "visible") wake();
  }

  function pausePoll(delay: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(resume, delay);
      function resume() {
        clearTimeout(timer);
        wakePoll = undefined;
        resolve();
      }
      wakePoll = resume;
    });
  }

  async function postResult(id: string, result: unknown, owner: AbortSignal) {
    if (checkExpiry()) return 410;
    if (calls.isTransfer(id) && !switchPost) {
      switchPost = new Promise<void>(resolve => { releaseSwitchPost = resolve; });
      inFlightPoll?.abort();
      wakePoll?.();
    }
    const headers = { "X-Voxel-Lease": lease, "X-Voxel-Call": id };
    const response = await request("result", { id, result }, 45_000, owner, headers);
    void response.body?.cancel().catch(() => {});
    if (response.status === 400 || response.status === 403) finish(statusError(invalidResponse(), expectedMode));
    return response.status;
  }

  function validateTransfer(value: unknown) {
    const result = value as { switched?: unknown; projectId?: unknown; name?: unknown } | null;
    const { projectId } = options.readBinding();
    return result?.switched === true && result.projectId === projectId && typeof result.name === "string";
  }

  function confirmTransfer() {
    serverBinding = options.readBinding();
    awaitingNewBinding = true;
    releaseSwitchPost?.();
    switchPost = undefined;
    releaseSwitchPost = undefined;
    options.onTransferComplete?.();
  }

  function pollBinding() {
    if (calls.transferring) return {};
    const { projectId, projectTitle } = options.readBinding();
    if (projectId !== serverBinding.projectId) throw invalidResponse();
    return { projectId, projectTitle };
  }

  function applyPoll(item: Poll, until: number, deliver: boolean) {
    verifyPoll(item, expectedMode, until);
    if (expectedMode === "local") {
      leaseUntil = until;
      if (checkExpiry()) return;
      scheduleExpiry(until);
      options.onStatus({ state: "ready", leaseUntil });
    } else if (item.status === "connected") {
      if (!positiveTimestamp(item.expiresAt)) throw invalidResponse();
      grantExpiresAt = item.expiresAt;
      if (checkExpiry()) return;
      scheduleExpiry(grantExpiresAt);
      options.onStatus({ state: "connected", expiresAt: grantExpiresAt });
    } else if (grantExpiresAt !== undefined) throw invalidResponse();
    // An OAuth grant can survive the poll lease, but calls from that lease have expired.
    if (!futureDeadline(until) || checkExpiry()) return;
    calls.renew(until);
    if (deliver && item.call && item.status === "connected") calls.receive(item.call, item.startBy!, item.finishBy);
  }

  async function pollOnce() {
    const controller = new AbortController();
    inFlightPoll = controller;
    try { return await readPoll(AbortSignal.any([life, controller.signal])); }
    catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      inFlightPoll = undefined;
    }
  }

  async function readPoll(owner: AbortSignal) {
    const original = serverBinding;
    const response = await request("poll", pollBinding(), 12_000, owner);
    const item = await awaitCapture(response.json(), owner).catch(() => null);
    owner.throwIfAborted();
    if (checkExpiry()) return;
    if (response.status === 410) {
      finish(statusError(undefined, expectedMode));
      return;
    }
    if (retryablePoll(response.status, item?.error)) throw new Error("Temporary poll failure");
    const sameBinding = original === serverBinding;
    if (response.status === 400 && (calls.transferring || !sameBinding)) return;
    if (response.status === 400 && awaitingNewBinding) {
      finish(statusError(undefined, expectedMode));
      return;
    }
    if (response.status !== 200) throw invalidResponse();
    if (item?.call) {
      const event = nativeDeliveries.get(response);
      item.call = { id: item.call.id, name: item.call.name, args: item.call.args, desktopEvent: event };
    }
    if (sameBinding) awaitingNewBinding = false;
    applyPoll(item, Number(response.headers.get("X-Voxel-Lease-Until")), sameBinding);
    return item as Poll;
  }

  function oauthWaiting(registration: Extract<Registration, { mode: "oauth" }>) {
    if (!futureDeadline(registration.expiresAt)) {
      finish(statusError(undefined, expectedMode));
      return;
    }
    const { code, expiresAt } = registration;
    options.onStatus({ state: "waiting", code, expiresAt });
  }

  async function poll(registration: Registration) {
    let delay = 500;
    while (!checkExpiry()) {
      if (switchPost) {
        await switchPost;
        continue;
      }
      try {
        const item = await pollOnce();
        if (registration.mode === "oauth" && item?.status === "waiting") oauthWaiting(registration);
        delay = 500;
      } catch (error) {
        if (checkExpiry() || error instanceof RelayProtocolError) throw error;
        const next = pollRetryStatus(registration);
        if (!next) throw error;
        options.onStatus(next);
        await pausePoll(delay);
        delay = Math.min(8_000, delay * 2);
      }
    }
  }

  function pollRetryStatus(registration: Registration): AgentRelayStatus | undefined {
    if (registration.mode === "local") return { state: "retrying" };
    const expiresAt = grantExpiresAt ?? registration.expiresAt;
    if (futureDeadline(expiresAt)) return { state: "reconnecting", expiresAt, code: grantExpiresAt ? undefined : registration.code };
  }

  async function register() {
    const response = await request("connect", {
      protocol: 2, expectedMode, sessionId, ...serverBinding, recheckOccupancyId,
    }, 5_000);
    registrationRejected = response.status !== 201 && response.status < 500;
    if (life.aborted) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    if (response.status === 409) {
      const data = await response.json().catch(() => null);
      if (data?.error === "active_window_exists") {
        finish({ state: "occupied", occupancy: parseOccupancy(data) });
        return;
      }
    }
    if (retryablePoll(response.status)) throw new Error("Temporary registration failure");
    if (response.status !== 201) throw invalidResponse();
    const registration = parseRegistration(await response.json().catch(() => null), expectedMode);
    if (life.aborted) return;
    if (registration.mode === "local") {
      leaseUntil = registration.leaseUntil;
      scheduleExpiry(leaseUntil);
      options.onLocalRegistered?.();
    }
    void poll(registration).catch(error => finish(statusError(error, expectedMode)));
  }

  if (!signal.aborted) {
    signal.addEventListener("abort", close, { once: true });
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wakeVisible);
    registrationRequest = register().catch(error => finish(recheckOccupancyId ? { state: "occupied" } : statusError(error, expectedMode))).finally(() => { registrationFinished = true; });
  }
  return Object.assign(close, { wake });
}
