import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createOAuth, mcpPath, pairingTtl } from "./oauth.mjs";
import { object, tools } from "./tools.mjs";
import { describeDomain, imageResult, promptTemplates, relayLimits, resolveInvocation, workflow } from "./catalog.mjs";
import { imageBytes, matchesResult } from "./image-result.mjs";

const host = "127.0.0.1";
const defaultPort = 4189;
const loopbackOrigins = new Set([4175, 5173].flatMap((port) =>
  ["127.0.0.1", "localhost"].map((name) => `http://${name}:${port}`)).concat("https://tauri.localhost", "tauri://localhost"));
const legacyVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const modernVersion = "2026-07-28";
const serverInfo = { name: "Archivox", version: "2.0.0" };
const capabilities = { tools: {} };
const instructions = promptTemplates.relay;
const longPollMs = 8_000;
const heartbeatMs = 35_000;
const receiptWindowMs = relayLimits.receiptMs;
const maxBody = relayLimits.studioInputBytes;
const studioKey = /^[a-f0-9-]{36}$/i;
const terminalError = (code, message) => ({ code, message });

function digestCall(name, input) {
  return createHash("sha256").update(JSON.stringify([name, input], (_, value) => object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex");
}

function captureDelivery(call) {
  return call.name === "scene_render" ? { finishBy: call.expiresAt } : {};
}

function retainedReceipt(call, result, receipt) {
  const saved = { ...receipt, replayed: false };
  if (call.name !== "scene_render" || call.leaf.effect !== "external" || call.args.download !== true) {
    return { ...result, receipt: saved };
  }
  const { image, images, data, base64, content, ...metadata } = result;
  return { ...metadata, replayed: true, receipt: saved };
}

function json(res, status, body, headers = {}) {
  return res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  }).end(JSON.stringify(body));
}

function rpc(res, id, result, modern) {
  if (modern) {
    result.resultType = "complete";
    result._meta = { "io.modelcontextprotocol/serverInfo": serverInfo };
  }
  return json(res, 200, { jsonrpc: "2.0", id, result });
}

function rpcError(res, status, id, code, message, data) {
  return json(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
}

function resultError(code, message) {
  return toolResult({ error: terminalError(code, message) }, true);
}

function imageContent(value, args, contract, resultBudget, metadataLimit) {
  const { image, images, ...metadata } = object(value) ? value : {};
  const single = contract.kind === "image";
  const payloads = single ? [image] : images;
  const limit = contract.imageLimit ? workflow.limits[contract.imageLimit] : resultBudget;
  if (!Array.isArray(payloads) || payloads.length > contract.count ||
      payloads.some(payload => !imageBytes(payload, contract, limit)) || !matchesResult(contract.binding, args, metadata) ||
      metadataLimit && Buffer.byteLength(JSON.stringify(metadata)) > metadataLimit) {
    return resultError(single ? "invalid_view" : "invalid_images", "The Studio did not return the expected image data and metadata.");
  }
  const pixels = payloads.map(({ mimeType, data }) => ({ type: "image", mimeType, data }));
  const text = { type: "text", text: JSON.stringify(metadata) };
  return { structuredContent: metadata, content: single ? [...pixels, text] : [text, ...pixels] };
}

function toolResult(value, isError = false, leaf, args) {
  if (leaf) {
    const { result, resultBudget } = leaf;
    const metadataLimit = relayLimits[result.metadataLimit];
    const downloadReplay = leaf.effect === "external" && args.download === true && value?.replayed === true &&
      typeof value.downloaded === "boolean" && !value.image && matchesResult(result.binding, args, value);
    if (!isError && imageResult(result) && !downloadReplay) return imageContent(value, args, result, resultBudget, metadataLimit);
    if (metadataLimit && Buffer.byteLength(JSON.stringify(value) ?? "") > metadataLimit) {
      return resultError("workflow_metadata_too_large", "The Studio exceeded the workflow metadata limit.");
    }
  }
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(object(value) ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function readBody(req, type, limit = maxBody) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== type) {
    throw Object.assign(new Error("Unsupported Content-Type"), { status: 415 });
  }
  if (Number(req.headers["content-length"]) > limit) {
    throw Object.assign(new Error("Request is too large"), { status: 413 });
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(Object.assign(new Error("Request is too large"), { status: 413 }));
      } else {
        chunks.push(chunk);
      }
    });
    req.on("error", reject);
    req.on("end", () => {
      if (size > limit) return;
      const value = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(type === "application/json" ? JSON.parse(value) : new URLSearchParams(value));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { status: 400 }));
      }
    });
  });
}

export function createRelay({ port = defaultPort, idleExitMs, parentStdin, publicOrigin, serveUi } = {}) {
  const base = publicOrigin ?? `http://${host}:${port}`;
  const authority = new URL(base).host;
  const studioOrigins = serveUi ? new Set([base]) : loopbackOrigins;
  const windows = new Map();
  let lastActiveAt = Date.now();
  let parentEnded = false;
  const isOpen = (window, now) => window.closedAt === undefined && (window.grantExpiresAt !== undefined
    ? window.grantExpiresAt > now : window.pairExpiresAt > now && window.leaseUntil > now);
  const canDispatch = (window, now = Date.now()) => isOpen(window, now) && window.leaseUntil > now;
  const windowError = (window) => window.closedAt === undefined
    ? terminalError("studio_unavailable", "The paired Studio window is temporarily unavailable.")
    : terminalError("window_closed", "The paired Studio window is closed. Reconnect the current Studio project.");
  const oauth = createOAuth(base, {
    json, isLive: canDispatch,
    findPairing: (code) => [...windows.values()].find((window) =>
      window.authMode === "oauth" && window.code === code && !window.pairUsed && canDispatch(window)),
  });

  function mayHaveCommitted(call) {
    return call.delivered && call.leaf.effect !== "read";
  }

  function retryHint(call) {
    return call.leaf.retry ?? relayLimits.retryUnknown;
  }

  function stopCalls(window, error) {
    for (const call of window.pending.values()) {
      stopCall(call, error);
    }
    window.wakePoll?.();
  }

  function stopCall(call, error) {
    call.finish({ error: mayHaveCommitted(call)
      ? terminalError("result_unknown", `The Studio disconnected while handling this call. ${retryHint(call)}`) : error });
  }

  function stopProjectRenders(window) {
    for (const call of window.pending.values()) {
      if (call.name === "scene_render" && call.projectGeneration !== window.projectGeneration) {
        stopCall(call, terminalError("studio_unavailable", "The Studio switched projects during this call."));
      }
    }
  }

  function updateWindow(window, now) {
    if (!isOpen(window, now)) window.closedAt ??= now;
    const online = canDispatch(window, now);
    if (!online) {
      window.sentStatus = undefined;
      stopCalls(window, windowError(window));
    }
    if (window.authMode === "direct" && window.closedAt !== undefined) window.receipts.clear();
    // A late sweep, resume, or explicit close cannot restart the offline receipt window.
    const unavailableAt = Math.min(window.closedAt ?? now, window.leaseUntil);
    for (const [opId, receipt] of window.receipts) {
      if (!online) receipt.expiresAt ??= unavailableAt + receiptWindowMs;
      if (receipt.expiresAt <= now) window.receipts.delete(opId);
    }
  }

  function cleanup(now = Date.now()) {
    oauth.cleanup(now);
    for (const [key, window] of windows) {
      updateWindow(window, now);
      if (window.closedAt !== undefined && (window.authMode === "direct" ||
          window.grantExpiresAt === undefined || window.closedAt + receiptWindowMs <= now)) {
        windows.delete(key);
      }
    }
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
      return {
        call: { id: call.id, name: call.name, args: call.args },
        startBy: Math.min(call.expiresAt, window.leaseUntil),
        ...captureDelivery(call),
      };
    }
  }

  function enqueue(window, { name, leaf, input, args }, res) {
    if (window.pending.size >= 16) {
      return { error: terminalError("studio_busy", "The Studio is handling too many requests.") };
    }
    return new Promise((resolve) => {
      const id = randomUUID();
      const timeoutMs = leaf.timeout === "long" ? relayLimits.longRequestMs : relayLimits.requestMs;
      const call = { id, name, leaf, args: input, opId: args.opId, projectGeneration: window.projectGeneration,
        expiresAt: Date.now() + timeoutMs, sendAfter: 0, delivered: false, finish, timeout };
      const timer = setTimeout(() => {
        updateWindow(window, Date.now());
        if (window.pending.has(id)) timeout();
      }, timeoutMs);
      function timeout() {
        finish({ error: terminalError(mayHaveCommitted(call) ? "result_unknown" : "studio_timeout",
          mayHaveCommitted(call) ? `The Studio did not return a result in time. ${retryHint(call)}` : "The Studio did not return this call in time.") });
      }
      function abandon() {
        if (!call.delivered) finish({ error: terminalError("cancelled", "The MCP client cancelled before delivery.") });
      }
      function finish(result) {
        clearTimeout(timer);
        res.off("close", abandon);
        window.pending.delete(id);
        resolve(result);
      }
      window.pending.set(id, call);
      res.once("close", abandon);
      window.wakePoll?.();
    });
  }

  function poll(res, window) {
    const delivery = nextCall(window);
    const status = window.grantExpiresAt ? "connected" : "waiting";
    if (delivery || window.sentStatus !== status) {
      window.sentStatus = status;
      return json(res, 200, { status, ...delivery, expiresAt: window.grantExpiresAt });
    }
    return new Promise((resolve) => {
      function finish() {
        clearTimeout(timer);
        window.wakePoll = undefined;
        res.off("close", gone);
        resolve();
      }
      function gone() { finish(); }
      function wake() {
        finish();
        if (res.destroyed) return;
        const now = Date.now();
        if (!isOpen(window, now)) return json(res, 410, { error: "window_closed" });
        if (!canDispatch(window, now)) {
          // A held poll can finish after the heartbeat, for example after system sleep.
          return json(res, 200, { status: "connected", expiresAt: window.grantExpiresAt });
        }
        window.sentStatus = window.grantExpiresAt ? "connected" : "waiting";
        return json(res, 200, { status: window.sentStatus, ...nextCall(window), expiresAt: window.grantExpiresAt });
      }
      const timer = setTimeout(wake, longPollMs);
      res.on("close", gone);
      window.wakePoll = wake;
    });
  }

  function renewStudioPoll(res, window, now) {
    window.leaseUntil = now + heartbeatMs;
    res.setHeader("Access-Control-Expose-Headers", "X-Voxel-Lease-Until");
    res.setHeader("X-Voxel-Lease-Until", String(window.leaseUntil));
    return poll(res, window);
  }

  function registerStudio(res, args, origin) {
    if (parentEnded) return json(res, 503, { error: "relay_shutting_down" });
    const { authMode = "oauth" } = args ?? {};
    if (!object(args) || !studioKey.test(args.lease) || typeof args.sessionId !== "string" || !args.sessionId
        || args.sessionId.length > 128 || typeof args.projectId !== "string" || !args.projectId
        || args.projectId.length > 256 || typeof args.projectTitle !== "string" || args.projectTitle.length > 256
        || (authMode !== "oauth" && authMode !== "direct")) {
      return json(res, 400, { error: "invalid_window" });
    }
    if (windows.has(args.lease)) return json(res, 409, { error: "window_exists" });
    if (windows.size >= 64) return json(res, 429, { error: "too_many_windows" });
    const now = Date.now();
    const window = {
      projectTitle: args.projectTitle, origin, authMode, pairExpiresAt: now + pairingTtl,
      leaseUntil: now + heartbeatMs, pending: new Map(), receipts: new Map(), projectGeneration: 0,
    };
    windows.set(args.lease, window);
    if (authMode === "direct") return json(res, 201, oauth.issueDirect(window, now));
    const code = window.code = randomBytes(5).toString("hex").toUpperCase();
    window.pairUsed = false;
    return json(res, 201, { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt: window.pairExpiresAt });
  }

  function receiveStudioResult(res, window, args) {
    if (!object(args) || typeof args.id !== "string" || !Object.hasOwn(args, "result")) {
      return json(res, 400, { error: "invalid_result" });
    }
    const call = window.pending.get(args.id);
    if (call && !call.delivered) return json(res, 410, { error: "window_closed" });
    if (call && call.expiresAt <= Date.now()) {
      call.timeout();
      return res.writeHead(204).end();
    }
    if (call) {
      const result = args.result;
      const currentProject = call.projectGeneration === window.projectGeneration;
      if (currentProject && result?.switched === true && call.leaf.projectSwitch) {
        window.projectGeneration++;
        stopProjectRenders(window);
        window.receipts.clear();
        if (typeof result.name === "string") window.projectTitle = result.name;
      }
      const receipt = object(result) && object(result.receipt) ? result.receipt : undefined;
      if (currentProject && call.leaf.effect !== "read" && receipt?.opId === call.opId && typeof call.opId === "string") {
        const key = call.opId;
        if (!window.receipts.has(key)) {
          if (window.receipts.size >= relayLimits.receipts) window.receipts.delete(window.receipts.keys().next().value);
          window.receipts.set(key, { digest: digestCall(call.name, call.args), result: retainedReceipt(call, result, receipt) });
        }
      }
      call.finish({ result });
    }
    return res.writeHead(204).end();
  }

  function resultBodyLimit(req, origin) {
    const window = windows.get(req.headers["x-voxel-lease"]);
    const call = window?.pending.get(req.headers["x-voxel-call"]);
    if (window?.origin === origin && canDispatch(window) && call?.delivered && call.expiresAt > Date.now()) return call.leaf.resultBudget;
    return relayLimits.resultBytes;
  }

  async function studio(req, res, route) {
    const origin = req.headers.origin;
    if (!studioOrigins.has(origin)) return json(res, 403, { error: "invalid_origin" });
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      return res.writeHead(204, {
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "content-type, x-voxel-lease, x-voxel-call",
        "Access-Control-Allow-Private-Network": "true",
      }).end();
    }
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST, OPTIONS" }).end();
    const body = await readBody(req, "application/json", route === "/studio/result" ? resultBodyLimit(req, origin) : maxBody);
    if (route === "/studio/result" && req.headers["x-voxel-call"] !== undefined
        && (body?.id !== req.headers["x-voxel-call"] || body?.lease !== req.headers["x-voxel-lease"])) {
      return json(res, 400, { error: "invalid_result" });
    }
    if (route === "/studio/connect") return registerStudio(res, body, origin);
    const window = object(body) ? windows.get(body.lease) : undefined;
    if (!window || window.origin !== origin) return json(res, 410, { error: "window_closed" });
    const now = Date.now();
    const closing = route === "/studio/close";
    if (closing) window.closedAt ??= now;
    updateWindow(window, now);
    if (closing) return res.writeHead(204).end();
    if (!isOpen(window, now)) return json(res, 410, { error: "window_closed" });
    if (route === "/studio/poll") {
      if (window.wakePoll) return json(res, 409, { error: "poll_in_progress" });
      return renewStudioPoll(res, window, now);
    }
    if (!canDispatch(window, now)) return json(res, 410, { error: "window_closed" });
    if (route === "/studio/result") return receiveStudioResult(res, window, body);
    return json(res, 404, { error: "unknown_endpoint" });
  }

  function activateDirectGrant({ window, expiresAt }) {
    if (window.authMode === "direct" && window.grantExpiresAt === undefined) {
      window.grantExpiresAt = expiresAt;
      window.wakePoll?.();
    }
  }

  async function mcp(req, res) {
    if (req.headers.origin) return json(res, 403, { error: "invalid_origin" });
    const grant = oauth.grant(req);
    if (!grant) return oauth.challenge(res, Boolean(req.headers.authorization));
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    let body;
    try {
      body = await readBody(req, "application/json", relayLimits.inputBytes);
    } catch (error) {
      if (!oauth.validGrant(grant, Date.now())) return oauth.challenge(res, true);
      if (error.status === 400) return rpcError(res, 400, null, -32700, "Parse error");
      throw error;
    }
    const now = Date.now();
    if (!oauth.validGrant(grant, now)) return oauth.challenge(res, true);
    if (!object(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string"
        || (body.id !== undefined && typeof body.id !== "number" && typeof body.id !== "string")) {
      return rpcError(res, 400, null, -32600, "Invalid request");
    }
    const { id, method, params } = body;
    if (grant.window.authMode === "direct" && params !== undefined && !object(params)) {
      return rpcError(res, 400, id, -32600, "Invalid request");
    }
    const version = req.headers["mcp-protocol-version"];
    const envelopeVersion = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    const modern = version === modernVersion && envelopeVersion === modernVersion;
    if (version && version !== modernVersion && !legacyVersions.includes(version)) {
      return rpcError(res, 400, id, -32022, "Unsupported protocol version");
    }
    if ((version === modernVersion || envelopeVersion !== undefined) && (!modern || req.headers["mcp-method"] !== method
      || (method === "tools/call" && req.headers["mcp-name"] !== params?.name))) {
      return rpcError(res, 400, id, -32020, "MCP headers do not match the request.");
    }

    function reply(result) {
      activateDirectGrant(grant);
      return rpc(res, id, result, modern);
    }

    if (id === undefined) return res.writeHead(202).end();
    if (method === "initialize" && !modern) {
      const protocolVersion = legacyVersions.includes(params?.protocolVersion) ? params.protocolVersion : legacyVersions[0];
      return reply({ protocolVersion, serverInfo, capabilities, instructions });
    }
    if (method === "server/discover" && modern) {
      return reply({ supportedVersions: [modernVersion], capabilities, instructions, ttlMs: 0, cacheScope: "private" });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") return reply({ tools, ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}) });
    if (method !== "tools/call") return rpcError(res, 200, id, -32601, "Method not found");
    const name = params?.name;
    const input = params?.arguments === undefined ? {} : params.arguments;
    const resolved = resolveInvocation(name, input);
    const details = resolved.error;
    if (details) return rpcError(res, 200, id, -32602, "Invalid Studio tool arguments: " + details.errors[0].fieldPath + " " + details.errors[0].message, details);
    const { leaf, args } = resolved;
    if (name === "domain_describe") {
      const description = describeDomain(args);
      if (description.error) return rpc(res, id, toolResult(description, true), modern);
      return reply(toolResult(description));
    }

    const window = grant.window;
    activateDirectGrant(grant);
    updateWindow(window, now);
    if (!canDispatch(window, now)) {
      const receipt = typeof args.opId === "string" && window.receipts.get(args.opId);
      if (receipt && name === "edit_receipt") return rpc(res, id, toolResult(receipt.result.receipt), modern);
      if (receipt && leaf.effect !== "read") {
        if (receipt.digest !== digestCall(name, input)) return rpc(res, id, resultError("op_id_conflict", "This opId was used for different arguments."), modern);
        return rpc(res, id, toolResult({ ...receipt.result, receipt: { ...receipt.result.receipt, replayed: true } },
          Boolean(receipt.result.error), leaf, args), modern);
      }
      return rpc(res, id, toolResult({ error: windowError(window) }, true), modern);
    }
    const answer = await enqueue(window, resolved, res);
    if (res.destroyed) return;
    return rpc(res, id, toolResult(answer.error ? { error: answer.error } : answer.result, Boolean(answer.error || answer.result?.error), leaf, args), modern);
  }

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (req.headers.host !== authority) return json(res, 403, { error: "invalid_host" });
      const url = new URL(req.url, base);
      if (url.origin !== base) return json(res, 403, { error: "invalid_origin" });
      if (serveUi?.(req, res, url.pathname)) return;
      cleanup();
      if (url.pathname.startsWith("/studio/")) return await studio(req, res, url.pathname);
      if (req.url === mcpPath) return await mcp(req, res);
      if (url.pathname === "/health" && req.method === "GET") {
        return json(res, 200, { ok: true, service: "voxel-studio-relay" });
      }
      if (req.headers.origin && req.headers.origin !== base) return json(res, 403, { error: "invalid_origin" });
      if (await oauth.route(req, res, url, readBody) !== false) return;
      return json(res, 404, { error: "unknown_endpoint" });
    } catch (error) {
      if (!res.headersSent) return json(res, error.status ?? 500, { error: error.status ? error.message : "internal_error" });
      res.end();
    }
  });
  function sweep() {
    const now = Date.now();
    cleanup(now);
    if (parentStdin ? !parentEnded : !idleExitMs) return;
    const active = [...windows.values()].some((window) =>
      canDispatch(window, now) || (window.grantExpiresAt > now && window.receipts.size > 0));
    if (active) lastActiveAt = now;
    else if (server.listening && (parentEnded || now - lastActiveAt >= idleExitMs)) {
      server.close();
      server.closeAllConnections();
    }
  }
  function parentDisconnected() {
    if (parentEnded) return;
    parentEnded = true;
    sweep();
  }
  const cleaner = setInterval(sweep, Math.min(2_000, idleExitMs ?? 2_000));
  cleaner.unref();
  if (parentStdin) {
    parentStdin.once("end", parentDisconnected);
    parentStdin.once("close", parentDisconnected);
    if (parentStdin.readableEnded || parentStdin.destroyed) parentDisconnected();
    parentStdin.resume();
    server.once("listening", () => { if (parentEnded) sweep(); });
  }
  server.on("close", () => {
    clearInterval(cleaner);
    parentStdin?.off("end", parentDisconnected).off("close", parentDisconnected).pause();
  });
  return { server, base, listen: () => server.listen(port, host) };
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const port = Number(process.env.VOXEL_RELAY_PORT || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid VOXEL_RELAY_PORT");
  const relay = createRelay({ port, idleExitMs: process.argv.includes("--idle-exit") ? 5 * 60_000 : undefined,
    parentStdin: process.argv.includes("--parent-stdin") ? process.stdin : undefined });
  relay.server.on("listening", () => console.log(`Archivox MCP listening at ${relay.base}${mcpPath}`));
  relay.listen();
}
