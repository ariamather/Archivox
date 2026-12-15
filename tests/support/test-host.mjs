import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const host = "127.0.0.1";
const portAttempts = 24;
const relayPortBase = 18500;
const relayPortCount = 1024;
let nextRelayPort = process.pid % relayPortCount;

export function viteFsUrl(file) {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  const segments = realpathSync(path).split(sep);
  const encoded = segments.map((part, index) =>
    index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part));
  const pathname = encoded.join("/");
  const suffix = /[/\\]$/.test(path) && !pathname.endsWith("/") ? "/" : "";
  return "/@fs/" + (pathname.startsWith("/") ? pathname.slice(1) : pathname) + suffix;
}

function portInUse(error) {
  return error?.code === "EADDRINUSE" || /Port \d+ is already in use/.test(error?.message ?? "");
}

async function createIsolatedVite(config, port) {
  const { createServer } = await import(pathToFileURL(require.resolve("vite")).href);
  const cache = await mkdtemp(join(tmpdir(), "voxel-test-vite-"));
  let server;
  try {
    const fs = config.server?.fs;
    const root = realpathSync(config.root ?? studio);
    server = await createServer({
      ...config,
      root,
      cacheDir: realpathSync(cache),
      plugins: [{
        name: "test-server-cleanup",
        enforce: "pre",
        configureServer(instance) { server = instance; },
      }, ...(config.plugins ?? [])],
      server: {
        watch: null,
        hmr: false,
        ws: false,
        ...config.server,
        ...(fs?.allow && { fs: { ...fs, allow: fs.allow.map(dir => realpathSync(dir)) } }),
        host,
        ...(port !== undefined && { port, strictPort: true }),
      },
    });
    if (port !== undefined) await server.listen();
  } catch (error) {
    try { await server?.close(); }
    finally { await rm(cache, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    throw error;
  }
  const close = server.close.bind(server);
  let closing;
  server.close = () => closing ??= (async () => {
    try { await close(); }
    finally { await rm(cache, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  })();
  return server;
}

export async function startTestVite(config = {}, { startPort = 18400 } = {}) {
  if (config.server?.middlewareMode) throw new Error("Use createTestSsr for middleware-mode Vite");
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) {
    throw new RangeError("Expected a nonzero Vite start port");
  }
  for (let port = startPort, attempts = 0; port <= 65535 && attempts < portAttempts; port++) {
    if (port === 5173) continue;
    attempts++;
    try { return await createIsolatedVite(config, port); }
    catch (error) { if (!portInUse(error)) throw error; }
  }
  throw new Error(`No available test Vite port starting at ${startPort}`);
}

export function createTestSsr(config = {}) {
  return createIsolatedVite({
    ...config,
    server: { ...config.server, middlewareMode: true, ws: false },
  });
}

// The caller holds the native lock until both the app and this server have closed.
export function startNativeTestVite(config) {
  return createIsolatedVite(config, 5173);
}

export function closeTestRelay(relay) {
  return new Promise((resolve, reject) => {
    relay.server.close(error => {
      if (!error || error.code === "ERR_SERVER_NOT_RUNNING") resolve();
      else reject(error);
    });
    relay.server.closeAllConnections();
  });
}

export async function startTestRelay(options) {
  const { createRelay } = await import("../../apps/relay/server.mjs");
  return listenTestRelay(port => createRelay({ ...options, port }));
}

export async function startTestWebRelay({ serveUi, hostedOAuth = false } = {}) {
  const { createWebRelay } = await import("../../apps/web/server.mjs");
  return listenTestRelay(port => createWebRelay({
    port, serveUi, publicOrigin: hostedOAuth ? `http://${host}:${port}` : undefined,
  }));
}

async function listenTestRelay(create) {
  for (let attempt = 0; attempt < portAttempts; attempt++) {
    const port = relayPortBase + nextRelayPort;
    nextRelayPort = (nextRelayPort + 1) % relayPortCount;
    const relay = create(port);
    const listening = once(relay.server, "listening");
    try {
      relay.listen();
      await listening;
      return relay;
    } catch (error) {
      await closeTestRelay(relay);
      if (!portInUse(error)) throw error;
    }
  }
  throw new Error("No available test Relay port");
}
