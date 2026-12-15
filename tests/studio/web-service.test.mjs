import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { createWebRelay, readStudioBuild, webOrigin } from "../../apps/web/server.mjs";
import { closeTestRelay, startTestWebRelay } from "../support/test-host.mjs";

const root = new URL("../../", import.meta.url);

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "voxel-web-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeBuild(build) {
  await Promise.all([mkdir(join(build, "assets"), { recursive: true }), mkdir(join(build, "licenses"), { recursive: true })]);
  await writeFile(join(build, "index.html"), "<html><head></head><body></body></html>");
  await writeFile(join(build, "assets", "main-x.js"), "export {}");
  await writeFile(join(build, "archivox.svg"), "<svg/>");
}

test("hosted workbench serves its build and uses its configured origin for MCP discovery and pairing", async t => {
  const build = await temporaryDirectory(t);
  await writeBuild(build);
  const publicOrigin = webOrigin("https://studio.example/");
  const relay = createWebRelay({ port: 0, publicOrigin, serveUi: await readStudioBuild(build) });
  relay.listen();
  await once(relay.server, "listening");
  t.after(() => closeTestRelay(relay));
  function get(path, method = "GET", headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: relay.server.address().port, method, path,
        headers: { host: "studio.example", ...headers } }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const index = await get("/");
  assert.equal((await get("/archivox.svg")).body, "<svg/>");
  assert.match(index.body, /name="voxel-relay" content="same-origin"/);
  assert.equal(index.headers["cache-control"], "no-cache");
  assert.equal((await get("/assets/main-x.js")).body, "export {}");
  assert.equal((await get("/assets/main-x.js","HEAD")).body, "");
  assert.equal((await get("/private-project.voxelproj")).status, 404);
  assert.equal((await get("/", "GET", {host:"unconfigured.example"})).status, 403);
  assert.equal((await get("/health", "GET", { host: "127.0.0.1:" + relay.server.address().port,
    "x-forwarded-host": "studio.example", "x-forwarded-proto": "https" })).status, 403);
  assert.equal((await get("/health", "GET", { host: "studio.example:443" })).status, 403);
  assert.deepEqual(JSON.parse((await get("/health", "GET", { origin: publicOrigin })).body), expectedHealth("oauth", "web"));
  assert.equal((await get("/health", "GET", { origin: "http://localhost:5173" })).status, 403);
  const metadata = JSON.parse((await get("/.well-known/oauth-authorization-server")).body);
  assert.equal(metadata.issuer, publicOrigin);
  assert.equal(metadata.token_endpoint, publicOrigin + "/token");
  const discovery = "/.well-known/oauth-protected-resource";
  const challenge = await get("/mcp", "POST");
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers["www-authenticate"], `Bearer resource_metadata="${publicOrigin}${discovery}/mcp", scope="studio"`);
  const resource = JSON.parse((await get(discovery)).body);
  assert.deepEqual(resource, JSON.parse((await get(discovery + "/mcp")).body));
  assert.equal(resource.resource, publicOrigin + "/mcp");
  assert.deepEqual(resource.authorization_servers, [publicOrigin]);
  assert.equal((await get(discovery + "/mcp/workflow")).status, 404);
  assert.equal((await get("/mcp/workflow", "POST")).status, 404);
  assert.equal((await get("/studio/connect","OPTIONS",{origin:publicOrigin})).status, 204);
  assert.equal((await get("/studio/connect","OPTIONS",{origin:"http://127.0.0.1:5173"})).status, 403);
  assert.throws(() => webOrigin("http://studio.example"));
  assert.throws(() => webOrigin("https://studio.example/editor"));
});

function expectedHealth(mode, surface) {
  return { ok: true, service: "voxel-studio-relay", protocol: 2, mode, surface, accepting: true };
}

async function connectStudio(base, origin, expectedMode, headers) {
  return fetch(base + "/studio/connect", {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify({ protocol: 2, expectedMode, sessionId: "fixture", projectId: "fixture",
      projectTitle: "Web fixture", lease: randomUUID() }),
  });
}

test("Web defaults to local mode and binds dynamic authority to the actual IPv4 port", async t => {
  assert.equal(createWebRelay().base, "http://127.0.0.1:4194");
  const relay = createWebRelay({ port: 0 });
  const ready = once(relay.server, "listening");
  relay.listen();
  await ready;
  t.after(() => closeTestRelay(relay));
  const { base } = relay;
  assert.equal(base, "http://127.0.0.1:" + relay.server.address().port);
  const response = await fetch(base + "/health", { headers: { origin: base } });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), expectedHealth("local", "web"));
  const localHost = base.replace("127.0.0.1", "localhost");
  assert.equal((await connectStudio(base, localHost, "local")).status, 403);
  const connected = await connectStudio(localHost, localHost, "local");
  assert.equal(connected.status, 201);
  assert.deepEqual(Object.keys(await connected.json()).sort(), ["leaseUntil", "mode", "status"]);
  assert.equal((await fetch(base + "/.well-known/oauth-authorization-server")).status, 404);
});

test("Web explicitly opts into OAuth on matching HTTP loopback only", async t => {
  const relay = await startTestWebRelay({ hostedOAuth: true, serveUi: (_req, res) => {
    res.writeHead(200).end("static fallback");
    return true;
  } });
  t.after(() => closeTestRelay(relay));
  const { base } = relay;
  assert.deepEqual(await (await fetch(base + "/health")).json(), expectedHealth("oauth", "web"));
  assert.equal((await fetch(base + "/mcp", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/mcp?x=1", { method: "POST" })).status, 404);
  assert.equal((await connectStudio(base, "http://localhost:4175", "oauth")).status, 403);
  const connected = await connectStudio(base, base, "oauth");
  assert.equal(connected.status, 201);
  const registration = await connected.json();
  assert.deepEqual(Object.keys(registration).sort(), ["code", "expiresAt", "mode"]);
  assert.match(registration.code, /^[A-F0-9]{5}-[A-F0-9]{5}$/);
  const port = Number(new URL(base).port);
  assert.equal(webOrigin("http://localhost:" + port, port), "http://localhost:" + port);
  for (const origin of ["", "https://studio.example?", "https://studio.example/#", "https://studio.example/.",
    "https://@studio.example", "https://studio.example.", "http://[::1]:" + port, "http://127.1:" + port,
    "http://127.0.0.1:1", "http://127.0.0.1:0" + port, " https://studio.example", "http://0.0.0.0:" + port]) {
    assert.throws(() => createWebRelay({ port, publicOrigin: origin }), /VOXEL_PUBLIC_ORIGIN/);
  }
});

async function freePort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function packagedCli(directory, entry, portKey, publicOrigin) {
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const env = { ...process.env, [portKey]: String(port) };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.VOXEL_PUBLIC_ORIGIN;
  if (publicOrigin) env.VOXEL_PUBLIC_ORIGIN = base;
  const offline = "import { Socket } from 'node:net'; Socket.prototype.connect = () => { throw new Error('Unexpected outbound connection'); };";
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(offline), entry], {
    cwd: directory, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = once(child, "exit");
  const output = createInterface({ input: child.stdout });
  async function stop() {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  try {
    const [line] = await Promise.race([once(output, "line"), exit.then(() => assert.fail("Packaged server stopped before listening"))]);
    return { base, port, pid: child.pid, line, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function withPackagedDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "voxel-web-"));
  let stop;
  try {
    await run(directory, fn => { stop = fn; });
  } finally {
    try { await stop?.(); }
    finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
}

async function copyResource(source, target) {
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
}

const relayClosure = ["server.mjs", "deployment.mjs", "local.mjs", "windows.mjs", "mcp.mjs", "tools.mjs",
  "schema.mjs", "catalog.mjs", "image-result.mjs", "sceneDiagnostics.mjs", "generated/catalog.runtime.json"];

test("the Tauri Relay resource closure starts offline from its mapped targets without OAuth", { timeout: 5_000 }, async t => {
  await withPackagedDirectory(async (directory, registerStop) => {
    const tauri = new URL("apps/desktop/src-tauri/", root);
    const { bundle } = JSON.parse(await readFile(new URL("tauri.conf.json", tauri), "utf8"));
    const resources = Object.entries(bundle.resources).filter(([, target]) => target.startsWith("relay/"));
    assert.deepEqual(resources.map(([, target]) => target.slice(6)).sort(), [...relayClosure].sort());
    for (const [source, target] of resources) await copyResource(new URL(source, tauri), join(directory, target));
    const { base, port, pid, line, stop } = await packagedCli(directory, "relay/server.mjs", "VOXEL_RELAY_PORT");
    registerStop(stop);
    assert.equal(line, "Archivox MCP listening at " + base + "/mcp");
    assert.deepEqual(await (await fetch(base + "/health")).json(), expectedHealth("local", "standalone"));
    assert.equal((await fetch(base + "/.well-known/oauth-authorization-server")).status, 404);
    t.diagnostic(JSON.stringify({ surface: "standalone", port, pid, resources: resources.length, health: 200 }));
  });
});

for (const mode of ["local", "oauth"]) {
  test("the Web ZIP module tuple starts offline in " + mode + " mode", { timeout: 5_000 }, async t => {
    await withPackagedDirectory(async (directory, registerStop) => {
      const paths = ["apps/web/server.mjs", ...[...relayClosure, "oauth.mjs"].map(file => "apps/relay/" + file)];
      for (const path of paths) await copyResource(new URL(path, root), join(directory, path));
      const build = join(directory, "apps/studio/dist");
      await writeBuild(build);
      const { base, port, pid, line, stop } = await packagedCli(directory, "apps/web/server.mjs", "VOXEL_WEB_PORT", mode === "oauth");
      registerStop(stop);
      assert.equal(line, "Archivox at " + base + ", MCP at " + base + "/mcp (listening on 127.0.0.1:" + port + ")");
      assert.deepEqual(await (await fetch(base + "/health")).json(), expectedHealth(mode, "web"));
      assert.equal((await (await fetch(base)).text()).match(/name="voxel-relay"/g)?.length, 1);
      assert.doesNotMatch(await readFile(join(build, "index.html"), "utf8"), /name="voxel-relay"/);
      const metadata = await fetch(base + "/.well-known/oauth-authorization-server");
      assert.equal(metadata.status, mode === "oauth" ? 200 : 404);
      t.diagnostic(JSON.stringify({ surface: "web", mode, port, pid, modules: paths.length, health: 200 }));
    });
  });
}
