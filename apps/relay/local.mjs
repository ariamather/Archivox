import { randomUUID } from "node:crypto";

const recheckWindowMs = 5_000;

export function createLocal() {
  let active;
  let expired;

  function windowState(window, now) {
    return Boolean(window && window === active && window.closedAt === undefined && window.leaseUntil > now);
  }

  function onClose(window, natural) {
    if (window !== active) return;
    expired = natural ? { id: window.occupancyId, until: window.leaseUntil + recheckWindowMs } : undefined;
    active = undefined;
  }

  function openWindow(window, now, recheck) {
    if (recheck !== undefined && (active || expired?.id !== recheck || expired.until <= now)) {
      return { status: 409, body: { error: "active_window_exists" } };
    }
    if (active) {
      return { status: 409, body: { error: "active_window_exists",
        occupancyId: active.occupancyId, retryAfterMs: Math.min(35_000, active.leaseUntil - now) } };
    }
    active = window;
    expired = undefined;
    window.occupancyId = randomUUID();
    return { status: 201, body: { mode: "local", status: "connected", leaseUntil: window.leaseUntil } };
  }

  function beginRequest() {
    return { window: active, generation: active?.projectGeneration };
  }

  return {
    openWindow, windowState, onClose, beginRequest,
    validateWindow({ window, generation }, now) {
      return windowState(window, now) && generation === window.projectGeneration;
    },
    renew(window) { window.occupancyId = randomUUID(); },
    pollStatus() { return { status: "connected" }; },
    sweep(now) { if (expired?.until <= now) expired = undefined; },
  };
}
