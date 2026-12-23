import { useLayoutEffect, useRef, useState } from "react";
import { awaitCapture } from "../agentCapture.ts";
import { connectAgentRelay, type AgentRelayDispatch, type AgentRelayStatus } from "../agentRelay.ts";
import { discoverRelay, readRelayStartFailure, relayMcpUrl, RelayProtocolError, resolveAgentRelayEndpoint, type RelayMode } from "../agentRelayEndpoint.ts";
import type { PairedRelay, RelayHandoff } from "./router/types.ts";
import { reconcileRelayPreference, saveRelayPreference } from "./useAgentHost.ts";

export const localMcpOwner = "archivox-local-mcp-v1";
const closeWaitMs = 4_200;
const recheckGraceMs = 250;

type RelayStatus = AgentRelayStatus | { state:
  "discovering" | "unavailable" | "idle" | "paused" | "conflict" | "checking-occupancy" | "closing" | "close-error" };
export type RelayView = {
  status: RelayStatus;
  mode?: RelayMode;
  address?: string;
  detected: boolean;
  storageFailed?: boolean;
};
type Binding = PairedRelay["binding"];
type RelayMount = {
  handoff: RelayHandoff;
  read: () => Binding;
  bind: (connection: PairedRelay) => AgentRelayDispatch;
  forget: (connection: PairedRelay) => void;
  report: (view: RelayView) => void;
};

function trackClose(handoff: RelayHandoff, mode: RelayMode, close: PairedRelay["close"]) {
  const pending = { close, mode, attempt: close() };
  handoff.pendingClose = pending;
  void pending.attempt.then(confirmed => {
    if (confirmed && handoff.pendingClose === pending) handoff.pendingClose = undefined;
  });
  return pending.attempt;
}

async function waitForClose(attempt: Promise<boolean>, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), closeWaitMs); });
  try { return await awaitCapture(Promise.race([attempt, bound]), signal); }
  finally { clearTimeout(timer); }
}

function retryDelay(failures: number, since: number) {
  if (Date.now() - since >= 60_000) return 30_000;
  const delay = Math.min(15_000, 500 * 2 ** Math.min(5, failures));
  return Math.min(15_000, delay + Math.floor(Math.random() * 0.2 * delay));
}

function hasProject(binding: Binding) {
  return Boolean(binding.session && binding.projectId);
}

export function mountRelayConnection({ handoff, read, bind, forget, report }: RelayMount) {
  const endpoint = resolveAgentRelayEndpoint();
  const { session, projectId } = read();
  reconcileRelayPreference(handoff);
  let mounted = true;
  let visiblePage = true;
  let detected = Boolean(handoff.mode);
  let blocked = false;
  let running: AbortController | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let failingSince: number | undefined;
  let readySince: number | undefined;
  let currentStatus: RelayStatus = { state: "discovering" };

  const mode = () => handoff.mode ?? endpoint?.expectedMode;
  const active = () => mounted && visiblePage && read().session === session && read().projectId === projectId;
  const current = (connection: PairedRelay) => active() && handoff.active === connection && !connection.controller.signal.aborted;

  function show(status: RelayStatus) {
    currentStatus = status;
    if (mounted) report({ status, mode: mode(), detected, storageFailed: handoff.storageFailed,
      address: endpoint && (detected || endpoint.surface === "standalone") ? relayMcpUrl(endpoint) : undefined });
  }

  function invalidate() {
    handoff.epoch = (handoff.epoch ?? 0) + 1;
    handoff.cancel?.();
    handoff.cancel = undefined;
    clearTimeout(scheduled);
    scheduled = undefined;
    if (handoff.occupancy) handoff.occupancy = { state: "conflict" };
  }

  function isRecheck(connection: PairedRelay) {
    return handoff.occupancy?.state === "rechecking" && handoff.occupancy.connection === connection;
  }

  function retire(connection: PairedRelay) {
    if (handoff.active !== connection) return;
    handoff.active = undefined;
    if (isRecheck(connection)) handoff.occupancy = { state: "conflict" };
    if (handoff.current?.connection === connection) handoff.current = null;
    const closed = trackClose(handoff, connection.mode, connection.close);
    connection.controller.abort();
    forget(connection);
    return closed;
  }

  function localBlocked() {
    if (handoff.localPreference !== "enabled") {
      show({ state: "paused" });
      return true;
    }
    if (handoff.occupancy?.state === "conflict") {
      show({ state: "conflict" });
      return true;
    }
    if (handoff.occupancy?.state === "rechecking") {
      show({ state: "checking-occupancy" });
      return true;
    }
    return false;
  }

  function schedule(delay: number) {
    clearTimeout(scheduled);
    scheduled = setTimeout(() => {
      scheduled = undefined;
      start();
    }, delay);
  }

  function retry() {
    readySince = undefined;
    failingSince ??= Date.now();
    show({ state: "retrying" });
    schedule(retryDelay(failures++, failingSince));
  }

  function occupied(status: Extract<AgentRelayStatus, { state: "occupied" }>, recheck: boolean) {
    if (!recheck && status.occupancy) {
      handoff.occupancy = { state: "waiting", recheck: status.occupancy };
      waitForOccupancy(status.occupancy.retryAt);
    } else conflict();
  }

  function waitForOccupancy(at: number) {
    show({ state: "checking-occupancy" });
    schedule(Math.max(0, at + recheckGraceMs - Date.now()));
  }

  function conflict() {
    handoff.occupancy = { state: "conflict" };
    show({ state: "conflict" });
  }

  function stable() {
    readySince ??= Date.now();
    if (Date.now() - readySince < 5_000) return;
    failures = 0;
    failingSince = undefined;
  }

  function notify(connection: PairedRelay, status: AgentRelayStatus) {
    connection.status = status;
    const recheck = isRecheck(connection);
    if (!current(connection)) {
      if (status.state === "lost" || status.state === "error") void retire(connection);
      return;
    }
    if (status.state === "occupied") {
      retire(connection);
      return occupied(status, recheck);
    }
    if (status.state === "lost" || status.state === "error") {
      retire(connection);
      if (recheck) return conflict();
      if (status.state === "lost") return retry();
      blocked = true;
    }
    if (status.state === "ready") stable();
    if (status.state === "retrying") readySince = undefined;
    show(recheck && status.state === "retrying" ? { state: "checking-occupancy" } : status);
  }

  function attach(connection: PairedRelay) {
    connection.binding = read();
    connection.send = bind(connection);
    connection.notify = status => notify(connection, status);
    show(isRecheck(connection) ? { state: "checking-occupancy" } : connection.status);
  }

  function register(relayMode: RelayMode, recheckOccupancyId?: string) {
    const connection: PairedRelay = {
      id: relayMode === "local" ? localMcpOwner : crypto.randomUUID(),
      mountId: relayMode === "local" ? crypto.randomUUID() : undefined,
      mode: relayMode, controller: new AbortController(), binding: read(),
      status: { state: "connecting" }, close: async () => true,
      send: async () => { throw new Error("MCP 连接正在启动。"); }, notify: () => {},
    };
    handoff.active = connection;
    if (recheckOccupancyId) handoff.occupancy = { state: "rechecking", connection };
    attach(connection);
    connection.close = connectAgentRelay({
      ...connection.binding, endpoint: endpoint!, expectedMode: relayMode,
      sessionId: connection.binding.session, recheckOccupancyId, signal: connection.controller.signal,
      readBinding: () => connection.binding,
      dispatch: (...args) => connection.send(...args), onStatus: status => connection.notify(status),
      onLocalRegistered: recheckOccupancyId ? () => {
        if (current(connection) && isRecheck(connection)) {
          handoff.occupancy = undefined;
          show({ state: "connecting" });
        }
      } : undefined,
      onTransferComplete: () => {
        if (handoff.current?.connection === connection) handoff.current = null;
      },
    });
  }

  async function ensureNative(signal: AbortSignal) {
    if (!endpoint?.native) return;
    const ensure = handoff.ensure ??= endpoint.native.invoke("relay_start").finally(() => { handoff.ensure = undefined; });
    await awaitCapture(ensure, signal);
  }

  async function discover(signal: AbortSignal) {
    await ensureNative(signal);
    const health = await discoverRelay(endpoint!, signal, handoff.mode);
    signal.throwIfAborted();
    if (!health) return undefined;
    handoff.mode = health.mode;
    detected = true;
    return health;
  }

  async function startAttempt(signal: AbortSignal, manual: boolean) {
    const pending = handoff.pendingClose;
    if (pending && !await confirmPending(pending, signal, manual)) return;
    signal.throwIfAborted();
    reconcileRelayPreference(handoff);
    if (mode() === "local" && localBlocked()) return;
    const health = await discover(signal);
    reconcileRelayPreference(handoff);
    const residual = waitingOccupancy();
    if (!health?.accepting) return residual ? conflict() : retryDiscovery();
    if (health.mode === "oauth" && !manual) {
      show({ state: "idle" });
      return;
    }
    if (health.mode === "local" && localBlocked()) return;
    if (residual && Date.now() > residual.retryAt + 2_000) return conflict();
    register(health.mode, residual?.id);
  }

  async function confirmPending(pending: NonNullable<RelayHandoff["pendingClose"]>, signal: AbortSignal, manual: boolean) {
    const attempt = pending.mode === "oauth" && manual
      ? trackClose(handoff, pending.mode, pending.close) : pending.attempt;
    const confirmed = await waitForClose(attempt, signal);
    if (confirmed || pending.mode === "local") return true;
    show({ state: "close-error" });
    return false;
  }

  function retryDiscovery() {
    if (mode() === "oauth") {
      show({ state: "error", error: "中继暂时不可用，请稍后重试。", retryable: true });
    } else retry();
  }

  function handleStartError(error: unknown) {
    if (waitingOccupancy()) return conflict();
    const failure = endpoint?.native ? readRelayStartFailure(error) : undefined;
    const message = error instanceof RelayProtocolError ? error.message
      : failure?.code === "unavailable" ? undefined : failure?.message;
    if (message === undefined) return retryDiscovery();
    blocked = true;
    show({ state: "error", error: message });
  }

  function waitingOccupancy() {
    return handoff.occupancy?.state === "waiting" ? handoff.occupancy.recheck : undefined;
  }

  function start(manual = false) {
    if (!active() || running || handoff.active || !hasProject(read()) || blocked && !manual) return;
    if (!endpoint) return show({ state: "unavailable" });
    reconcileRelayPreference(handoff);
    if (mode() === "local" && localBlocked()) return;
    const residual = waitingOccupancy();
    if (residual && Date.now() < residual.retryAt + recheckGraceMs) return waitForOccupancy(residual.retryAt);
    if (mode() === "oauth" && detected && !manual) return show({ state: "idle" });
    const controller = new AbortController();
    const { signal } = controller;
    const epoch = handoff.epoch;
    running = controller;
    handoff.cancel = () => { running = undefined; controller.abort(); };
    if (!residual) show({ state: "discovering" });
    void startAttempt(signal, manual).catch(error => {
      if (!signal.aborted && handoff.epoch === epoch) handleStartError(error);
    }).finally(() => {
      if (running !== controller) return;
      running = undefined;
      handoff.cancel = undefined;
    });
  }

  async function disconnect() {
    const connection = handoff.active;
    const pending = handoff.pendingClose;
    if (connection?.mode !== "oauth" && pending?.mode !== "oauth") return;
    if (currentStatus.state === "closing") return;
    invalidate();
    const epoch = handoff.epoch;
    show({ state: "closing" });
    const closed = await (connection ? retire(connection) : trackClose(handoff, "oauth", pending!.close));
    if (active() && handoff.epoch === epoch) show({ state: closed ? "idle" : "close-error" });
  }

  function stopForPreference() {
    if (mode() === "oauth" || handoff.localPreference === "enabled") return;
    invalidate();
    if (handoff.active) void retire(handoff.active);
    if (mode() === "local") show({ state: "paused" });
    else start();
  }

  function pause() {
    saveRelayPreference(handoff, false);
    stopForPreference();
  }

  function restart(manual = false) {
    clearTimeout(scheduled);
    scheduled = undefined;
    blocked = false;
    start(manual);
  }

  function resume() {
    saveRelayPreference(handoff, true);
    handoff.occupancy = undefined;
    restart(true);
  }

  function wake() {
    if (scheduled !== undefined && !handoff.occupancy) restart();
  }

  function wakeVisible() {
    if (document.visibilityState === "visible") wake();
  }

  function pagehide() {
    visiblePage = false;
    invalidate();
    if (handoff.active) void retire(handoff.active);
  }

  function pageshow() {
    if (visiblePage) return;
    visiblePage = true;
    start();
  }

  function adoptOrStart() {
    const transfer = handoff.current;
    const connection = transfer?.connection;
    if (transfer && connection && current(connection) && hasProject(read()) && transfer.target === projectId &&
        (transfer.adoptedSession === session || !transfer.adoptedSession && connection.binding.session !== session) &&
        (connection.mode !== "local" || handoff.localPreference === "enabled")) {
      transfer.adoptedSession = session;
      attach(connection);
    } else {
      if (handoff.active) void retire(handoff.active);
      start();
    }
  }

  function detach(connection: PairedRelay) {
    if (handoff.current?.connection !== connection) return void retire(connection);
    forget(connection);
    const notify = connection.notify;
    // React can replay layout effects in the newly adopted session before the result is delivered.
    queueMicrotask(() => {
      if (connection.notify === notify) void retire(connection);
    });
  }

  handoff.onPreferenceChange = stopForPreference;
  window.addEventListener("pagehide", pagehide);
  window.addEventListener("pageshow", pageshow);
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", wakeVisible);
  adoptOrStart();

  return {
    pause,
    resume,
    retry: () => handoff.active ? handoff.active.close.wake?.() : restart(),
    pair: () => {
      if (mode() === "oauth" && detected && currentStatus.state !== "closing") restart(true);
    },
    disconnect,
    dispose() {
      mounted = false;
      invalidate();
      const connection = handoff.active;
      if (connection) detach(connection);
      if (handoff.onPreferenceChange === stopForPreference) handoff.onPreferenceChange = undefined;
      window.removeEventListener("pagehide", pagehide);
      window.removeEventListener("pageshow", pageshow);
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wakeVisible);
    },
  };
}

export function useRelayConnection(binding: Binding, handoff: RelayHandoff, bind: RelayMount["bind"], forget: RelayMount["forget"]) {
  const [view, report] = useState<RelayView>({ status: { state: "discovering" }, detected: false });
  const latest = useRef({ binding, bind, forget });
  const mount = useRef<ReturnType<typeof mountRelayConnection> | undefined>(undefined);
  useLayoutEffect(() => { latest.current = { binding, bind, forget }; });
  useLayoutEffect(() => {
    const connection = mountRelayConnection({
      handoff, read: () => latest.current.binding, bind: relay => latest.current.bind(relay),
      forget: relay => latest.current.forget(relay), report,
    });
    mount.current = connection;
    return () => {
      mount.current = undefined;
      connection.dispose();
    };
  }, [handoff, binding.session, binding.projectId]);
  useLayoutEffect(() => {
    const active = handoff.active;
    if (active && active.binding.session === binding.session && active.binding.projectId === binding.projectId) {
      active.binding.projectTitle = binding.projectTitle;
    }
  }, [handoff, binding]);
  return { view, mount };
}
