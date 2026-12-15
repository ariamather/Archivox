import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { relayLimits } from "./catalog.mjs";
import { allowedOrigin, defaultPort, deployment, host, mcpPath, requestAuthority, requestTarget } from "./deployment.mjs";
import { createLocal } from "./local.mjs";
import { createMcp } from "./mcp.mjs";
import { createWindows } from "./windows.mjs";

const oauthPaths = new Set(["/authorize", "/register", "/token", "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);

function json(res, status, body, headers = {}) {
  return res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  }).end(JSON.stringify(body));
}

function readBody(req, type, limit = relayLimits.studioInputBytes) {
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

function cors(res, origin, methods) {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", methods);
  res.setHeader("Access-Control-Allow-Headers", "content-type, x-voxel-lease, x-voxel-call");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function health(req, res, config, authority, accepting) {
  if (req.headersDistinct.origin) {
    const origin = allowedOrigin(req, config, authority) ??
      (req.headersDistinct.origin.length === 1 && req.headersDistinct.origin[0] === authority ? authority : undefined);
    if (!origin) return json(res, 403, { error: "invalid_origin" });
    cors(res, origin, "GET, OPTIONS");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
  }
  if (req.method !== "GET") return res.writeHead(405, { Allow: "GET, OPTIONS" }).end();
  return json(res, 200, { ok: true, service: "voxel-studio-relay", protocol: 2,
    mode: config.mode, surface: config.surface, accepting });
}

export function createRelay({ port = defaultPort, idleExitMs, parentStdin, surface = "standalone",
  publicOrigin, oauthFactory, serveUi } = {}) {
  const settings = { port, surface, publicOrigin };
  let config = deployment(settings);
  let accepting = true;
  let inflight = 0;
  let drainTimer;
  const transport = { json, readBody, accepting: () => accepting };
  const strategy = config.mode === "oauth" ? oauthFactory?.(config.base, transport) : createLocal();
  if (!strategy) throw new Error("Web OAuth requires an authorization factory.");
  const windows = createWindows(config.mode, strategy, transport);
  const mcp = createMcp(strategy, windows, transport);

  async function route(req, res, url, authority) {
    const path = url.pathname;
    if (req.url === mcpPath) return mcp(req, res);
    if (path === "/health") return health(req, res, config, authority, accepting);
    if (path.startsWith("/studio/")) {
      const origin = allowedOrigin(req, config, authority);
      if (!origin) return json(res, 403, { error: "invalid_origin" });
      cors(res, origin, "POST, OPTIONS");
      if (req.method === "OPTIONS") return res.writeHead(204).end();
      return windows.studio(req, res, path, origin);
    }
    if (oauthPaths.has(path) && strategy.route) {
      const origins = req.headersDistinct.origin;
      if (origins && (origins.length !== 1 || origins[0] !== authority)) return json(res, 403, { error: "invalid_origin" });
      if (await strategy.route(req, res, url, readBody) !== false) return;
    }
    if (!oauthPaths.has(path) && path !== mcpPath && !path.startsWith("/mcp/") && serveUi?.(req, res, path)) return;
    return json(res, 404, { error: "unknown_endpoint" });
  }

  function closeListener(force = false) {
    if (server.listening) server.close();
    if (force) server.closeAllConnections();
  }

  function finishResponse() {
    inflight--;
    if (!accepting && inflight === 0) closeListener();
  }

  const server = createServer(async (req, res) => {
    inflight++;
    res.once("close", finishResponse);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const authority = requestAuthority(req, config);
      if (!authority) return json(res, 403, { error: "invalid_host" });
      const url = requestTarget(req.url, authority);
      if (!url) return json(res, 403, { error: "invalid_target" });
      windows.sweep(Date.now());
      await route(req, res, url, authority);
    } catch (error) {
      if (res.destroyed) return;
      if (!res.headersSent) return json(res, error.status ?? 500, { error: error.status ? error.message : "internal_error" });
      res.end();
    }
  });

  function drainListener() {
    if (!server.listening) return;
    drainTimer = setTimeout(() => closeListener(true), 1_000);
    if (inflight === 0) closeListener();
  }

  function drain() {
    if (!accepting) return;
    accepting = false;
    windows.drain(Date.now());
    drainListener();
  }

  function sweep() {
    const now = Date.now();
    windows.sweep(now);
    if (!parentStdin && idleExitMs && now - windows.lastActivity(now) >= idleExitMs) drain();
  }

  const cleaner = setInterval(sweep, Math.min(2_000, idleExitMs ?? 2_000));
  cleaner.unref();
  server.on("listening", () => {
    if (port === 0 && config.mode === "local") config = deployment({ ...settings, port: server.address().port });
    if (!accepting) drainListener();
  });
  if (parentStdin) {
    parentStdin.once("end", drain);
    parentStdin.once("close", drain);
    if (parentStdin.readableEnded || parentStdin.destroyed) drain();
    else parentStdin.resume();
  }
  server.on("close", () => {
    clearInterval(cleaner);
    clearTimeout(drainTimer);
    parentStdin?.off("end", drain).off("close", drain).pause();
  });
  return { server, get base() { return config.base; }, listen: () => server.listen(port, host) };
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const port = Number(process.env.VOXEL_RELAY_PORT || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid VOXEL_RELAY_PORT");
  const relay = createRelay({ port, idleExitMs: process.argv.includes("--idle-exit") ? 5 * 60_000 : undefined,
    parentStdin: process.argv.includes("--parent-stdin") ? process.stdin : undefined });
  relay.server.on("listening", () => console.log("Archivox MCP listening at http://" + host + ":" + port + mcpPath));
  relay.listen();
}
