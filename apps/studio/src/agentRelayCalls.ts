import { RelayResultDelivery, relayToolError, type RetainDeliveryCheck } from "./agentRelayDelivery.ts";
import { isRenderInvocation } from "../../relay/catalog.mjs";
import { awaitCapture, captureDeadline, captureSignal, captureStopped, checkCapture } from "./agentCapture.ts";
import { retireDesktopAgentEvent, type DesktopAgentEvent } from "./projectStore/desktopAdapter.ts";

export type RelayCall = { id: string; name: unknown; args: unknown; desktopEvent?: DesktopAgentEvent };
export type RelayCallTransfer = { begin: () => void; cancel: () => void };
export type AgentRelayDispatch = (name: unknown, args: unknown, signal: AbortSignal,
  retain?: RetainDeliveryCheck, transfer?: RelayCallTransfer, event?: DesktopAgentEvent) => Promise<unknown>;

type PendingCall = {
  controller: AbortController;
  delivery: RelayResultDelivery;
  result: Promise<unknown>;
  sending: boolean;
  forgetAfter: number;
  signal: AbortSignal;
  dispose: () => void;
};
type CancelledCall = { finishBy: number; retryRead: boolean };
type CallEntry = PendingCall | CancelledCall | null;
type RenderDeadline = ReturnType<typeof captureDeadline> & { at: number };
type CallOptions = {
  signal: AbortSignal;
  dispatch: AgentRelayDispatch;
  post: (id: string, value: unknown, signal: AbortSignal) => Promise<number>;
  onLost: () => void;
  validateTransfer: (value: unknown) => boolean;
  confirmTransfer: () => void;
};

export function futureDeadline(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && Date.now() < at;
}

const tooLarge = { error: { code: "result_too_large",
  message: "This tool result exceeded the relay transfer limit. Export to a file for the complete build." } };
const tooLate = { error: { code: "studio_timeout", message: "工作台工具调用已超时。" } };

function disposableCall(entry: CallEntry) {
  if (entry === null) return true;
  if ("finishBy" in entry) return !futureDeadline(entry.finishBy);
  return !entry.sending && Date.now() >= entry.forgetAfter;
}

async function retryPost(delay: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>(resolve => { timer = setTimeout(resolve, delay); });
  try { await awaitCapture(wait, signal); }
  catch { /* The connection retired while waiting. */ }
  finally { clearTimeout(timer); }
}

export function createRelayCalls({ signal: stopped, dispatch, post, onLost, validateTransfer, confirmTransfer }: CallOptions) {
  const calls = new Map<string, CallEntry>();
  let renderLease: ReturnType<typeof captureDeadline> | undefined;
  let transferring: string | undefined;
  let transferTimer: ReturnType<typeof setTimeout> | undefined;

  function releaseCall(entry: CallEntry) {
    if (!entry || !("result" in entry)) return;
    entry.dispose();
    entry.controller.abort();
  }

  function clearCalls() {
    endTransfer();
    renderLease?.dispose();
    for (const entry of calls.values()) releaseCall(entry);
    calls.clear();
  }

  function renew(until: number) {
    if (renderLease?.renew(until)) return;
    renderLease?.dispose();
    renderLease = captureDeadline(until, "工作台中继连接已超时。");
  }

  function endTransfer() {
    clearTimeout(transferTimer);
    transferring = undefined;
  }

  function transferFor(id: string): RelayCallTransfer {
    return {
      begin() {
        stopped.throwIfAborted();
        if (transferring === id) return;
        if (transferring) throw new Error("工程切换正在进行。");
        transferring = id;
        transferTimer = setTimeout(onLost, 120_000);
        for (const [other, entry] of calls) {
          if (other === id) continue;
          calls.set(other, null);
          releaseCall(entry);
        }
      },
      cancel() {
        if (transferring === id) endTransfer();
      },
    };
  }

  function startCall(call: RelayCall, startBy: number, finishBy?: number) {
    const controller = new AbortController();
    const life = captureSignal(controller.signal, stopped)!;
    const deadline = finishBy === undefined ? undefined : { at: finishBy, ...captureDeadline(finishBy) };
    const signal = deadline ? captureSignal(captureSignal(life, deadline.signal), renderLease?.signal)! : life;
    const delivery = new RelayResultDelivery();
    const result = Promise.resolve().then(() => {
      if (!futureDeadline(startBy)) return tooLate;
      checkCapture(signal);
      return dispatch(call.name, call.args, signal, delivery.retain, transferFor(call.id), call.desktopEvent);
    }).catch(relayToolError);
    const retire = () => {
      if (call.desktopEvent) void retireDesktopAgentEvent(call.desktopEvent).catch(() => {});
    };
    const entry: PendingCall = { controller, delivery, result, sending: false, signal, dispose: retire,
      forgetAfter: finishBy ?? startBy + 120_000 };
    calls.set(call.id, entry);
    if (deadline) watchDeadline(call, entry, deadline);
    return entry;
  }

  function watchDeadline(call: RelayCall, entry: PendingCall, deadline: RenderDeadline) {
    const retire = entry.dispose;
    function abort() {
      entry.dispose();
      if (calls.get(call.id) !== entry) return;
      const retryRead = !deadline.signal.aborted && isRenderInvocation(call.name, call.args) &&
        (call.args as { download?: unknown } | null)?.download !== true;
      calls.set(call.id, { finishBy: deadline.at, retryRead });
    }
    entry.signal.addEventListener("abort", abort, { once: true });
    entry.dispose = () => {
      entry.signal.removeEventListener("abort", abort);
      deadline.dispose();
      retire();
    };
    if (entry.signal.aborted) abort();
  }

  function attemptForDelivery(call: RelayCall, startBy: number, finishBy?: number) {
    const entry = calls.get(call.id);
    if (entry === null) return;
    if (entry === undefined) return startCall(call, startBy, finishBy);
    if ("result" in entry) return entry;
    if (entry.retryRead && futureDeadline(entry.finishBy) && futureDeadline(startBy) &&
        renderLease && !captureStopped(renderLease.signal)) {
      return startCall(call, startBy, entry.finishBy);
    }
  }

  function receive(call: RelayCall, startBy: number, finishBy?: number) {
    if (transferring && transferring !== call.id) return;
    const entry = attemptForDelivery(call, startBy, finishBy);
    if (!entry || entry.sending) return;
    entry.sending = true;
    pruneCalls();
    void answer(call.id, entry);
  }

  function acknowledge(id: string, entry: PendingCall) {
    if (transferring === id) {
      confirmTransfer();
      endTransfer();
    }
    entry.dispose();
    calls.set(id, null);
    pruneCalls();
  }

  function pruneCalls() {
    if (calls.size <= 128) return;
    for (const [id, entry] of calls) {
      if (!disposableCall(entry)) continue;
      calls.delete(id);
      releaseCall(entry);
      if (calls.size <= 128) break;
    }
  }

  async function answer(id: string, entry: PendingCall) {
    const { delivery, signal } = entry;
    try {
      let value = await awaitCapture(entry.result, signal).catch(() => null);
      for (let retry = 0; retry < 3; retry++) {
        const checked = await awaitCapture(delivery.forPost(value), signal).catch(() => null);
        if (calls.get(id) !== entry || captureStopped(signal)) return;
        if (transferring === id && !validateTransfer(checked)) return onLost();
        const status = await post(id, checked, signal).catch(() => undefined);
        if (calls.get(id) !== entry || captureStopped(signal)) return;
        if (status === 410) return onLost();
        if (status === 204) return acknowledge(id, entry);
        if (status === 413) value = tooLarge;
        else await retryPost(250 * (retry + 1), signal);
      }
      if (transferring === id) onLost();
    } finally {
      entry.sending = false;
    }
  }

  return { clear: clearCalls, renew, receive, isTransfer: (id: string) => transferring === id,
    get transferring() { return transferring !== undefined; } };
}
