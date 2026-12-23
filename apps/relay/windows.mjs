import { randomUUID } from "node:crypto";
import { isRenderInvocation, relayLimits } from "./catalog.mjs";
import { object } from "./tools.mjs";

const longPollMs = 8_000;
const heartbeatMs = 35_000;
const studioKey = /^[a-f0-9-]{36}$/i;
const studioRoutes = new Set(["/studio/connect", "/studio/poll", "/studio/result", "/studio/close"]);
const terminalError = (code, message) => ({ code, message });

export const unavailable = terminalError("studio_unavailable", "Open a Studio project or restore its MCP connection.");
const closed = terminalError("window_closed", "The Studio window is closed. Reconnect the current Studio project.");
const busy = terminalError("studio_busy", "The Studio is busy. Retry after its pending calls finish.");

function bounded(value, max) {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function title(value) {
  return typeof value === "string" && value.length <= 256;
}

function validRegistration(args, mode) {
  return object(args) && args.protocol === 2 && args.expectedMode === mode &&
    !Object.hasOwn(args, "authMode") && typeof args.lease === "string" && studioKey.test(args.lease) &&
    bounded(args.sessionId, 128) && bounded(args.projectId, 256) && title(args.projectTitle) &&
    (args.recheckOccupancyId === undefined || (typeof args.recheckOccupancyId === "string" && studioKey.test(args.recheckOccupancyId)));
}

function mayHaveCommitted(call) {
  return call.delivered && call.leaf.effect !== "read";
}

function unknown(call, message) {
  return terminalError("result_unknown", message + " " + (call.leaf.retry ?? relayLimits.retryUnknown));
}

function confirmedDeleteCancellation(window, result) {
  if (result.projectId !== window.projectId) return false;
  const fields = Object.keys(result).length;
  return Object.hasOwn(result, "switched") ? result.switched === false && fields === 3 : fields === 2;
}

function confirmedSwitchOutcome(window, call, result) {
  if (call.leaf.id === "project.delete" && result?.deleted === false) return confirmedDeleteCancellation(window, result);
  const error = result?.error?.code;
  if (error === "result_unknown" || error === "result_too_large") return false;
  return typeof result?.switched === "boolean" || typeof error === "string";
}

function settle(window, error, except) {
  for (const call of window.pending.values()) {
    if (call !== except) call.finish({ error: mayHaveCommitted(call)
      ? unknown(call, "The Studio interrupted this call.") : error });
  }
  if (!except) window.wakePoll?.();
}

function nextCall(window) {
  const now = Date.now();
  for (const call of window.pending.values()) {
    if (call.expiresAt <= now) {
      call.timeout();
      continue;
    }
    if (call.sendAfter > now) continue;
    call.sendAfter = now + 3_000;
    call.delivered = true;
    const startBy = Math.min(call.expiresAt, window.leaseUntil);
    const render = isRenderInvocation(call.name, call.args);
    const unitTransition = call.leaf.id === "site.focus_unit" || call.leaf.id === "site.unfocus_unit";
    const layout = call.leaf.id === "site.propose";
    if (render) call.startBy = Math.min(call.startBy ?? startBy, startBy);
    return {
      call: { id: call.id, name: call.name, args: call.args },
      startBy: call.startBy ?? startBy,
      ...((render || unitTransition || layout) && { finishBy: call.expiresAt }),
    };
  }
}

export function createWindows(mode, strategy, { json, readBody, accepting }) {
  const windows = new Map();
  let lastActiveAt = Date.now();

  function canDispatch(window, now = Date.now()) {
    return strategy.windowState(window, now) && window.leaseUntil > now;
  }

  function closeWindow(window, at, natural = false) {
    window.closedAt = at;
    lastActiveAt = at;
    strategy.onClose(window, natural);
    if (mode === "local") windows.delete(window.lease);
    strategy.updateReceipts?.(window, at, false);
    settle(window, natural ? unavailable : closed);
  }

  function updateWindow(window, now) {
    if (window.closedAt === undefined && !strategy.windowState(window, now)) {
      closeWindow(window, Math.min(now, window.leaseUntil), mode === "local");
    }
    const online = canDispatch(window, now);
    strategy.updateReceipts?.(window, now, online);
    if (!online && window.closedAt === undefined) {
      window.sentStatus = undefined;
      settle(window, unavailable);
    }
  }

  function sweep(now) {
    strategy.sweep(now);
    for (const [lease, window] of windows) {
      updateWindow(window, now);
      if (window.closedAt !== undefined && strategy.discard?.(window, now)) windows.delete(lease);
    }
  }

  function enqueue(window, { name, leaf, input, args }, res) {
    const exclusive = mode === "local" && leaf.projectSwitch;
    if (window.pending.size >= 16 || window.switchCall || (exclusive && window.pending.size)) return { error: busy };
    return new Promise(resolve => {
      const id = randomUUID();
      const timeoutMs = leaf.timeout === "long" ? relayLimits.longRequestMs : relayLimits.requestMs;
      const call = { id, name, leaf, args: input, opId: args.opId, projectGeneration: window.projectGeneration,
        expiresAt: Date.now() + timeoutMs, sendAfter: 0, delivered: false, finish, timeout };
      const timer = setTimeout(() => {
        updateWindow(window, Date.now());
        if (window.pending.has(id)) timeout();
      }, timeoutMs);
      function timeout() {
        if (exclusive && call.delivered) return closeWindow(window, Date.now());
        finish({ error: mayHaveCommitted(call) ? unknown(call, "The Studio did not return a result in time.") :
          terminalError("studio_timeout", "The Studio did not return this call in time.") });
      }
      function abandon() {
        if (!call.delivered) finish({ error: terminalError("cancelled", "The MCP client cancelled before delivery.") });
        else if (exclusive) closeWindow(window, Date.now());
      }
      function finish(result) {
        clearTimeout(timer);
        res.off("close", abandon);
        window.pending.delete(id);
        if (window.switchCall === call) window.switchCall = undefined;
        resolve(result);
      }
      window.pending.set(id, call);
      if (exclusive) window.switchCall = call;
      res.once("close", abandon);
      window.wakePoll?.();
    });
  }

  function pollReply(res, window, status, delivery) {
    window.sentStatus = status.status;
    return json(res, 200, { ...status, ...delivery });
  }

  function poll(res, window) {
    const status = strategy.pollStatus(window);
    const delivery = nextCall(window);
    if (window.closedAt !== undefined) return json(res, 410, { error: "window_closed" });
    if (delivery || window.sentStatus !== status.status) return pollReply(res, window, status, delivery);
    return new Promise(resolve => {
      function finish() {
        clearTimeout(timer);
        window.wakePoll = undefined;
        res.off("close", finish);
        resolve();
      }
      function wake() {
        finish();
        if (res.destroyed) return;
        const now = Date.now();
        if (!strategy.windowState(window, now)) return json(res, 410, { error: "window_closed" });
        if (!canDispatch(window, now)) return json(res, 200, strategy.pollStatus(window));
        const next = nextCall(window);
        if (window.closedAt !== undefined) return json(res, 410, { error: "window_closed" });
        return pollReply(res, window, strategy.pollStatus(window), next);
      }
      const timer = setTimeout(wake, longPollMs);
      res.once("close", finish);
      window.wakePoll = wake;
    });
  }

  function renewPoll(res, window, args, now) {
    if (window.wakePoll) return json(res, 409, { error: "poll_in_progress" });
    if (args.projectId !== undefined || args.projectTitle !== undefined) {
      if (args.projectId !== window.projectId || !title(args.projectTitle)) return json(res, 400, { error: "invalid_window" });
      window.projectTitle = args.projectTitle;
    }
    window.leaseUntil = now + heartbeatMs;
    strategy.renew?.(window);
    res.setHeader("Access-Control-Expose-Headers", "X-Voxel-Lease-Until");
    res.setHeader("X-Voxel-Lease-Until", String(window.leaseUntil));
    return poll(res, window);
  }

  function register(res, args, origin, now) {
    if (!validRegistration(args, mode)) return json(res, 400, { error: "invalid_window" });
    if (windows.has(args.lease)) return json(res, 409, { error: "window_exists" });
    if (windows.size >= 64) return json(res, 429, { error: "too_many_windows" });
    const { lease, projectId, projectTitle } = args;
    const window = { lease, projectId, projectTitle, origin, leaseUntil: now + heartbeatMs,
      pending: new Map(), projectGeneration: 0 };
    const { status, body } = strategy.openWindow(window, now, args.recheckOccupancyId);
    if (status === 201) windows.set(lease, window);
    return json(res, status, body);
  }

  function switchProject(window, call, result) {
    if (!bounded(result.projectId, 256) || !title(result.name) || result.error) {
      closeWindow(window, Date.now());
      return false;
    }
    window.projectId = result.projectId;
    window.projectTitle = result.name;
    window.projectGeneration++;
    strategy.clearReceipts?.(window);
    settle(window, unavailable, call);
    return true;
  }

  function receiveResult(res, window, args, now) {
    if (typeof args.id !== "string" || !Object.hasOwn(args, "result")) return json(res, 400, { error: "invalid_result" });
    const call = window.pending.get(args.id);
    if (call && !call.delivered) return json(res, 410, { error: "window_closed" });
    if (!call) return res.writeHead(204).end();
    if (call.expiresAt <= now) {
      call.timeout();
      return res.writeHead(204).end();
    }
    const result = args.result;
    const current = call.projectGeneration === window.projectGeneration;
    if (window.switchCall === call && (!current || !confirmedSwitchOutcome(window, call, result))) {
      closeWindow(window, now);
      return json(res, 410, { error: "window_closed" });
    }
    if (current && call.leaf.projectSwitch && result?.switched === true && !switchProject(window, call, result)) {
      return json(res, 410, { error: "window_closed" });
    }
    if (current) strategy.remember?.(window, call, result);
    call.finish({ result });
    return res.writeHead(204).end();
  }

  function resultBodyLimit(req, origin) {
    const window = windows.get(req.headers["x-voxel-lease"]);
    const call = window?.pending.get(req.headers["x-voxel-call"]);
    if (window?.origin === origin && canDispatch(window) && call?.delivered && call.expiresAt > Date.now()) {
      return call.leaf.resultBudget;
    }
    return relayLimits.resultBytes;
  }

  function validResultHeaders(req, args) {
    const lease = req.headersDistinct["x-voxel-lease"];
    const call = req.headersDistinct["x-voxel-call"];
    if (!lease && !call) return true;
    return lease?.length === 1 && call?.length === 1 && args?.lease === lease[0] && args?.id === call[0];
  }

  async function studio(req, res, route, origin) {
    if (!studioRoutes.has(route) || req.url !== route) return json(res, 404, { error: "unknown_endpoint" });
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST, OPTIONS" }).end();
    if (!accepting()) return json(res, 503, { error: "relay_shutting_down" });
    const result = route === "/studio/result";
    const args = await readBody(req, "application/json", result ? resultBodyLimit(req, origin) : relayLimits.studioInputBytes);
    if (!accepting()) return json(res, 503, { error: "relay_shutting_down" });
    if (result && !validResultHeaders(req, args)) return json(res, 400, { error: "invalid_result" });
    const now = Date.now();
    if (route === "/studio/connect") {
      sweep(now);
      return register(res, args, origin, now);
    }
    const window = object(args) && windows.get(args.lease);
    if (!window || window.origin !== origin) return json(res, 410, { error: "window_closed" });
    updateWindow(window, now);
    if (!strategy.windowState(window, now)) return json(res, 410, { error: "window_closed" });
    if (route === "/studio/close") {
      closeWindow(window, now);
      return res.writeHead(204).end();
    }
    if (route === "/studio/poll") return renewPoll(res, window, args, now);
    if (!canDispatch(window, now)) return json(res, 410, { error: "window_closed" });
    return receiveResult(res, window, args, now);
  }

  return {
    studio, enqueue, sweep, canDispatch, updateWindow,
    lastActivity(now) {
      return [...windows.values()].some(window => canDispatch(window, now)) ? now : lastActiveAt;
    },
    drain(now) {
      for (const window of windows.values()) if (window.closedAt === undefined) closeWindow(window, now);
    },
  };
}
