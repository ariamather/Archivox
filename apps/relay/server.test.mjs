import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { closeTestRelay, startTestRelay } from "../../tests/support/test-host.mjs";

const allowedOrigin = "http://127.0.0.1:4175";
const modern = "2026-07-28";
const redirect = "http://localhost:9999/callback";
const formHeaders = { "Content-Type": "application/x-www-form-urlencoded" };
const testEpoch = 1_800_000_000_000;
const fourHours = 4 * 60 * 60_000;
const invalidResources = base => [
  [],
  [base + "/mcp", base + "/mcp"],
  [base + "/mcp/workflow"],
  [base + "/mcp?workflow=1"],
  [base + "/mcp?"],
  [base + "/%6dcp"],
  ["https://example.com/mcp"],
];

function withResources(params, resources) {
  const form = new URLSearchParams(params);
  form.delete("resource");
  for (const resource of resources) form.append("resource", resource);
  return form;
}

async function startRelay(t, options) {
  const relay = await startTestRelay(options);
  t.after(() => closeTestRelay(relay));
  return relay;
}

async function startRelayCli(t, ...flags) {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");

  // IPC only advances the test clock. It does not hold the child open.
  const clock = `import { mock } from "node:test";
    mock.timers.enable({ apis: ["Date", "setInterval"], now: ${testEpoch} });
    process.on("message", milliseconds => {
      mock.timers.tick(milliseconds);
      process.send("advanced");
    });
    process.channel.unref();`;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(clock),
    fileURLToPath(new URL("./server.mjs", import.meta.url)), ...flags], {
    env: { ...process.env, VOXEL_RELAY_PORT: String(port) }, stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  const exited = once(child, "exit");
  const output = createInterface({ input: child.stdout });
  const lines = [];
  let stderr = "";
  output.on("line", line => lines.push(line));
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const base = `http://127.0.0.1:${port}`;
  const [ready] = await Promise.race([once(output, "line"), exited.then(() => assert.fail(stderr || "Relay exited before listening"))]);
  assert.equal(ready, `Archivox MCP listening at ${base}/mcp`);
  async function advance(milliseconds) {
    const message = once(child, "message");
    child.send(milliseconds);
    const [reply] = await message;
    assert.equal(reply, "advanced");
  }
  async function expectExit() {
    assert.deepEqual(await exited, [0, null]);
    assert.deepEqual(lines, [ready]);
  }
  return { base, child, advance, expectExit };
}

function jsonPost(base, path, body, headers = {}) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

function studioRequest(base, origin, lease = randomUUID()) {
  return { lease, post: (path, data = {}, headers = {}) => jsonPost(base, "/studio/" + path,
    { lease, ...data }, { Origin: origin, ...headers }) };
}

function connectStudio(studio, projectTitle, options) {
  return studio.post("connect", { sessionId: randomUUID(), projectId: randomUUID(), projectTitle, ...options });
}

async function openStudio(base, projectTitle, origin = allowedOrigin) {
  const studio = studioRequest(base, origin);
  const response = await connectStudio(studio, projectTitle);
  assert.equal(response.status, 201);
  return { ...studio, ...await response.json() };
}

async function readDirect(response, studio) {
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["accessToken", "authMode", "claimBy", "expiresAt"]);
  const { authMode, accessToken, claimBy, expiresAt } = body;
  assert.equal(authMode, "direct");
  assert.ok(typeof accessToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(accessToken));
  return { ...studio, authorization: "Bearer " + accessToken, claimBy, expiresAt };
}

async function openDirect(base, projectTitle, origin = allowedOrigin) {
  const studio = studioRequest(base, origin);
  return readDirect(await connectStudio(studio, projectTitle, { authMode: "direct" }), studio);
}

async function authorize(base, pairing) {
  const client = await (await jsonPost(base, "/register", { client_name: "Acceptance", redirect_uris: [redirect], token_endpoint_auth_method: "none" })).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomUUID();
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge,
    code_challenge_method: "S256", resource: base + "/mcp", state, scope: "studio" });
  const browser = await fetch(base + "/authorize?" + params);
  assert.equal(browser.status, 200);
  const [, txn] = (await browser.text()).match(/name="txn" value="([^"]+)"/);
  const approve = (body) => fetch(base + "/authorize", {
    method: "POST", headers: { ...formHeaders, Origin: base }, body: new URLSearchParams({ txn, ...body }), redirect: "manual",
  });
  const preview = await approve({ pairing });
  return { preview, approve, state, verifier, client, params };
}

async function tokenRequest(base, flow) {
  const approve = await flow.approve({ confirm: "yes" });
  assert.equal(approve.status, 303);
  const callback = new URL(approve.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.equal(callback.searchParams.get("state"), flow.state);
  assert.equal(callback.searchParams.get("iss"), base);
  const params = new URLSearchParams({
    client_id: flow.client.client_id, redirect_uri: redirect, code: callback.searchParams.get("code"), grant_type: "authorization_code",
    code_verifier: flow.verifier, resource: base + "/mcp",
  });
  return { params, request: (body = params) => fetch(base + "/token", { method: "POST", headers: formHeaders, body }) };
}

async function exchange(base, flow) {
  const { request } = await tokenRequest(base, flow);
  const result = await request();
  assert.equal(result.status, 200);
  assert.equal((await request()).status, 400);
  return "Bearer " + (await result.json()).access_token;
}

function mcp(base, authorization, method, params = {}, version, id = 1) {
  const headers = { ...(authorization && { Authorization: authorization }) };
  if (version) {
    headers["MCP-Protocol-Version"] = version;
    headers["Mcp-Method"] = method;
    if (method === "tools/call") headers["Mcp-Name"] = params.name;
    if (version === modern) params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": modern } };
  }
  return jsonPost(base, "/mcp", { jsonrpc: "2.0", id, method, params }, headers);
}

async function callTool(base, authorization, name, args = {}) {
  const response = await mcp(base, authorization, "tools/call", { name, arguments: args });
  assert.equal(response.status, 200);
  return (await response.json()).result.structuredContent;
}

function nextRequestBody(server) {
  return new Promise(resolve => server.once("request", req => req.once("end", resolve)));
}

async function holdMcpBody(server, base, authorization, method) {
  const received = once(server, "request");
  const req = httpRequest(base + "/mcp", { method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" } });
  const response = once(req, "response");
  response.catch(() => {}); // The test server may close before the held request finishes.
  req.flushHeaders();
  await received;
  return async () => {
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method }));
    const [res] = await response;
    res.resume();
    return res.statusCode;
  };
}

async function assertInvalidToken(response) {
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /error="invalid_token"/);
  assert.deepEqual(await response.json(), { error: "invalid_token" });
}

async function dispatch(studio, result) {
  let call;
  while (!call) ({ call } = await (await studio.post("poll")).json());
  assert.equal((await studio.post("result", { id: call.id, result })).status, 204);
  return call;
}

test("loopback relay admits the macOS Tauri origin without admitting opaque origins", async (t) => {
  const { base } = await startRelay(t);
  const url = base + "/studio/connect";
  const accepted = await fetch(url, { method: "OPTIONS", headers: { Origin: "tauri://localhost" } });
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get("Access-Control-Allow-Origin"), "tauri://localhost");
  for (const Origin of ["null", "tauri://example.com"]) {
    assert.equal((await fetch(url, { method: "OPTIONS", headers: { Origin } })).status, 403);
  }
});

test("OAuth uses one explicit audience at discovery, authorization and token exchange", async t => {
  const { base } = await startRelay(t);
  assert.deepEqual(await (await fetch(base + "/health")).json(), { ok: true, service: "voxel-studio-relay" });
  const rejected = await mcp(base, undefined, "initialize");
  assert.equal(rejected.status, 401);
  const audience = base + "/mcp";
  const discoveryPath = "/.well-known/oauth-protected-resource";
  assert.match(rejected.headers.get("www-authenticate"), new RegExp(`resource_metadata="${base}${discoveryPath}/mcp"`));
  const root = await (await fetch(base + discoveryPath)).json();
  const scoped = await (await fetch(base + discoveryPath + "/mcp")).json();
  assert.deepEqual(root, scoped);
  assert.equal(root.resource, audience);
  assert.deepEqual(root.authorization_servers, [base]);
  for (const path of ["/mcp/workflow", "/mcp/", "/mcp?workflow=1", "/mcp?", discoveryPath + "/mcp/workflow", discoveryPath + "/mcp?"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(base + path, { method, redirect: "manual" });
      assert.equal(response.status, 404, method + " " + path);
      assert.equal(response.headers.has("location"), false);
    }
  }
  assert.equal((await fetch(audience, { headers: { Origin: base } })).status, 403);
  const csrf = await jsonPost(base, "/studio/connect", {}, { Origin: "https://example.com" });
  assert.equal(csrf.status, 403);
  const foreignRedirect = await jsonPost(base, "/register", { redirect_uris: ["https://example.com/callback"] });
  assert.equal(foreignRedirect.status, 400);

  const studioA = await openStudio(base, "Cabin <A>");
  assert.deepEqual(Object.keys(studioA).sort(), ["code", "expiresAt", "lease", "post"]);
  const flowA = await authorize(base, studioA.code);
  const consent = await flowA.preview.text();
  assert.match(consent, /Cabin &lt;A&gt;/);
  assert.match(consent, /建筑工作流.*候选截图.*人工断点仍由你批准/);
  for (const resources of invalidResources(base)) {
    const response = await fetch(base + "/authorize?" + withResources(flowA.params, resources));
    assert.equal(response.status, 400, JSON.stringify(resources));
  }
  const { params, request } = await tokenRequest(base, flowA);
  for (const resources of invalidResources(base)) {
    const rejected = await request(withResources(params, resources));
    assert.equal(rejected.status, 400, JSON.stringify(resources));
    assert.equal((await rejected.json()).error, "invalid_grant");
  }
  const wrongVerifier = new URLSearchParams(params);
  wrongVerifier.set("code_verifier", randomBytes(32).toString("base64url"));
  assert.equal((await request(wrongVerifier)).status, 400);
  const token = await request();
  assert.equal(token.status, 200);
  const payload = await token.json();
  assert.equal(payload.expires_in, 14_400);
  const authorization = "Bearer " + payload.access_token;
  assert.equal((await request()).status, 400);
  assert.equal((await authorize(base, studioA.code)).preview.status, 400);
  const replacement = await startRelay(t);
  assert.equal((await mcp(replacement.base, authorization, "tools/list")).status, 401);
});

test("codes are rejected after expiry or closure of the paired window", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { base } = await startRelay(t);
  const closed = await openStudio(base, "Closed");
  const { request: exchangeClosed } = await tokenRequest(base, await authorize(base, closed.code));
  assert.equal((await closed.post("close")).status, 204);
  assert.equal((await exchangeClosed()).status, 400);

  const live = await openStudio(base, "Live");
  const { request: exchangeExpired } = await tokenRequest(base, await authorize(base, live.code));
  t.mock.timers.tick(31_000);
  assert.equal((await live.post("poll")).status, 200);
  t.mock.timers.tick(30_000);
  assert.equal((await exchangeExpired()).status, 400);
});

test("direct and OAuth registrations issue only their own credential and isolate identical project IDs", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base } = await startRelay(t);
  const first = studioRequest(base, allowedOrigin);
  const ids = { sessionId: "same-session", projectId: "same-project" };
  for (const authMode of [null, "unknown"]) {
    const invalid = await connectStudio(first, "Same project", { ...ids, authMode });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "invalid_window" });
  }

  const contenders = await Promise.all([0, 1].map(() =>
    connectStudio(first, "Same project", { ...ids, authMode: "direct" })));
  assert.deepEqual(contenders.map(response => response.status).sort(), [201, 409]);
  const direct = await readDirect(contenders.find(response => response.status === 201), first);
  assert.deepEqual(await contenders.find(response => response.status === 409).json(), { error: "window_exists" });
  assert.equal(direct.claimBy, testEpoch + 5 * 60_000);
  assert.equal(direct.expiresAt, testEpoch + fourHours);
  assert.equal((await connectStudio(first, "Same project", { ...ids, authMode: "oauth" })).status, 409);
  assert.deepEqual(await (await direct.post("poll")).json(), { status: "waiting" });

  const other = studioRequest(base, allowedOrigin);
  const registration = await connectStudio(other, "Same project", { ...ids, authMode: "oauth" });
  assert.equal(registration.status, 201);
  const oauth = await registration.json();
  assert.deepEqual(Object.keys(oauth).sort(), ["code", "expiresAt"]);
  assert.equal(oauth.expiresAt, direct.claimBy);
  assert.equal((await connectStudio(other, "Same project", { ...ids, authMode: "direct" })).status, 409);
  assert.equal((await authorize(base, direct.authorization.slice("Bearer ".length))).preview.status, 400);
  assert.equal((await mcp(base, "Bearer " + oauth.code, "ping")).status, 401);
  assert.equal((await mcp(base, undefined, "ping")).status, 401);
  await assertInvalidToken(await mcp(base, "Bearer " + "A".repeat(43), "ping"));
  assert.equal((await studioRequest(base, allowedOrigin).post("poll", {}, { Authorization: direct.authorization })).status, 410);
  assert.equal((await direct.post("close", {}, { Origin: "http://localhost:4175" })).status, 410);

  const oauthGrant = await exchange(base, await authorize(base, oauth.code));
  const edit = { opId: "same-op", previewId: "same-preview" };
  const receipt = { opId: edit.opId, status: "committed", replayed: false };
  const directResult = { receipt: { ...receipt, changed: 1 } };
  const oauthResult = { receipt: { ...receipt, changed: 2 } };
  const [directReply, oauthReply] = await Promise.all([
    callTool(base, direct.authorization, "edit_commit", edit),
    callTool(base, oauthGrant, "edit_commit", edit),
    dispatch(direct, directResult),
    dispatch(other, oauthResult),
  ]);
  assert.deepEqual(directReply, directResult);
  assert.deepEqual(oauthReply, oauthResult);
  const copiedBearer = Buffer.from(direct.authorization).toString();
  assert.equal((await mcp(base, copiedBearer, "ping")).status, 200);
  assert.equal((await direct.post("close")).status, 204);
  await assertInvalidToken(await mcp(base, copiedBearer, "ping"));
  assert.equal((await other.post("close")).status, 204);
  assert.deepEqual(await callTool(base, oauthGrant, "edit_receipt", { opId: edit.opId }), oauthResult.receipt);
  const pending = await openStudio(base, "Before mode change");
  const { request } = await tokenRequest(base, await authorize(base, pending.code));
  assert.equal((await pending.post("close")).status, 204);
  const replacement = await openDirect(base, "After mode change");
  assert.equal((await authorize(base, pending.code)).preview.status, 400);
  assert.equal((await request()).status, 400);
  assert.deepEqual(await (await replacement.post("poll")).json(), { status: "waiting" });
});

for (const sameOrigin of [false, true]) {
  test(`direct registration uses the ${sameOrigin ? "same-origin" : "loopback"} control plane and canonical MCP path`, async t => {
    const { base } = await startRelay(t, sameOrigin ? { serveUi: () => false } : undefined);
    const origin = sameOrigin ? base : "tauri://localhost";
    const client = studioRequest(base, origin);
    const path = base + "/studio/connect";
    const preflight = await fetch(path, { method: "OPTIONS", headers: { Origin: origin } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    for (const Origin of [undefined, "null", "https://example.test"]) {
      const headers = Origin === undefined ? {} : { Origin };
      assert.equal((await fetch(path, { method: "OPTIONS", headers })).status, 403);
      assert.equal((await fetch(path, { method: "POST", headers })).status, 403);
    }
    assert.equal((await fetch(path, { method: "POST", headers: { Origin: origin } })).status, 415);
    const accepted = await readDirect(await connectStudio(client, "Allowed", { authMode: "direct" }), client);
    const headers = { Authorization: accepted.authorization };
    const wrongHost = httpRequest(base + "/mcp", { headers: { ...headers, Host: "example.test" } });
    const wrongHostResponse = once(wrongHost, "response");
    wrongHost.end();
    const [rejected] = await wrongHostResponse;
    assert.equal(rejected.statusCode, 403);
    rejected.resume();
    assert.equal((await jsonPost(base, "/mcp", {}, { ...headers, Origin: origin })).status, 403);
    assert.equal((await jsonPost(base, "/mcp?project=other", {}, headers)).status, 404);
    assert.equal((await mcp(base, accepted.authorization, "initialize", { protocolVersion: "2025-11-25" })).status, 200);
    assert.deepEqual(await (await accepted.post("poll")).json(), { status: "connected", expiresAt: accepted.expiresAt });
  });
}

test("only valid online MCP requests claim a direct grant before its fixed deadline", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const first = await openDirect(base, "Claim at the boundary");
  const second = await openDirect(base, "Do not claim at the boundary");
  for (const studio of [first, second]) {
    assert.deepEqual(await (await studio.post("poll")).json(), { status: "waiting" });
  }

  const headers = { Authorization: first.authorization };
  assert.equal((await fetch(base + "/mcp", { headers })).status, 405);
  const brokenJson = await fetch(base + "/mcp", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{" });
  assert.equal((await brokenJson.json()).error.code, -32700);
  assert.equal((await jsonPost(base, "/mcp", {}, headers)).status, 400);
  assert.equal((await mcp(base, first.authorization, "ping", null)).status, 400);
  assert.equal((await mcp(base, first.authorization, "ping", {}, "unsupported")).status, 400);
  assert.equal((await jsonPost(base, "/mcp", { jsonrpc: "2.0", id: 1, method: "ping" },
    { ...headers, "MCP-Protocol-Version": modern })).status, 400);
  assert.equal((await jsonPost(base, "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, headers)).status, 202);
  const unknown = await mcp(base, first.authorization, "unknown");
  assert.equal((await unknown.json()).error.code, -32601);
  const invalid = await mcp(base, first.authorization, "tools/call", { name: "scene_state", arguments: { projectId: "other" } });
  assert.equal((await invalid.json()).error.code, -32602);
  assert.equal((await callTool(base, first.authorization, "domain_describe", { cursor: "stale" })).error.code, "invalid_cursor");

  for (let elapsed = 30_000; elapsed <= 270_000; elapsed += 30_000) {
    t.mock.timers.setTime(testEpoch + elapsed);
    const waiting = [];
    for (const studio of [first, second]) {
      const bodyRead = nextRequestBody(server);
      waiting.push(studio.post("poll"));
      await bodyRead;
    }
    t.mock.timers.tick(8_000);
    for (const response of waiting) assert.deepEqual(await (await response).json(), { status: "waiting" });
  }

  t.mock.timers.setTime(first.claimBy - 1);
  const delayedClaim = await holdMcpBody(server, base, second.authorization, "tools/list");
  const pollRead = nextRequestBody(server);
  const poll = first.post("poll");
  await pollRead;
  const [listed, discovered] = await Promise.all([
    mcp(base, first.authorization, "tools/list"),
    mcp(base, first.authorization, "server/discover", {}, modern),
  ]);
  assert.equal((await listed.json()).result.tools.length, 13);
  assert.deepEqual((await discovered.json()).result.supportedVersions, [modern]);
  assert.deepEqual(await (await poll).json(), { status: "connected", expiresAt: first.expiresAt });

  t.mock.timers.tick(1);
  assert.equal(await delayedClaim(), 401);
  await assertInvalidToken(await mcp(base, second.authorization, "ping"));
  assert.equal((await second.post("poll")).status, 410);
  t.mock.timers.setTime(first.expiresAt - 1);
  assert.deepEqual(await (await first.post("poll")).json(), { status: "connected", expiresAt: first.expiresAt });
  assert.equal((await mcp(base, first.authorization, "tools/list")).status, 200);
  const delayedExpiry = await holdMcpBody(server, base, first.authorization, "ping");
  t.mock.timers.tick(1);
  assert.equal(await delayedExpiry(), 401);
  await assertInvalidToken(await mcp(base, first.authorization, "ping"));
  assert.equal((await first.post("poll")).status, 410);
});

for (const sameOrigin of [false, true]) {
  test(`a paired ${sameOrigin ? "same-origin" : "loopback"} Studio can resume with its original lease`, { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base, server } = await startRelay(t, sameOrigin ? { serveUi: () => false } : undefined);
    const origin = sameOrigin ? base : allowedOrigin;
    const studio = await openStudio(base, "Sleeping Studio", origin);
    const grant = await exchange(base, await authorize(base, studio.code));
    const expiry = testEpoch + fourHours;
    const scene = { projectId: "original-project" };
    assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt: expiry });

    const pollBody = nextRequestBody(server);
    const outstanding = studio.post("poll");
    await pollBody;
    t.mock.timers.tick(34_999);
    assert.equal((await mcp(base, grant, "ping")).status, 200);
    assert.equal((await mcp(base, grant, "tools/list")).status, 200);
    const duplicate = await studio.post("poll");
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { error: "poll_in_progress" });
    t.mock.timers.tick(1);
    assert.equal((await callTool(base, grant, "scene_state")).error.code, "studio_unavailable");
    assert.deepEqual(await (await outstanding).json(), { status: "connected", expiresAt: expiry });
    assert.equal((await fetch(base + "/health")).status, 200);
    assert.equal((await studio.post("poll", {}, { Origin: "http://localhost:4175" })).status, sameOrigin ? 403 : 410);
    assert.equal((await studioRequest(base, origin).post("poll", {}, { Authorization: grant })).status, 410);
    assert.equal((await studio.post("result", { id: randomUUID(), result: scene })).status, 410);
    assert.equal((await authorize(base, studio.code)).preview.status, 400);
    assert.equal((await callTool(base, grant, "scene_state")).error.code, "studio_unavailable");

    t.mock.timers.tick(321_000);
    assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt: expiry });
    const [read, delivered] = await Promise.all([callTool(base, grant, "scene_state"), dispatch(studio, scene)]);
    assert.deepEqual(read, scene);
    assert.equal(delivered.name, "scene_state");

    if (sameOrigin) {
      t.mock.timers.setTime(expiry - 1);
      assert.equal((await studio.post("poll")).status, 200);
      t.mock.timers.tick(1);
      assert.equal((await studio.post("poll")).status, 410);
      const rejected = await mcp(base, grant, "ping");
      assert.equal(rejected.status, 401);
      assert.equal((await rejected.json()).error, "invalid_token");
    } else {
      assert.equal((await studio.post("close")).status, 204);
      assert.equal((await studio.post("poll")).status, 410);
      assert.equal((await callTool(base, grant, "scene_state")).error.code, "window_closed");
    }
    assert.equal((await fetch(base + "/health")).status, 200);
  });
}

test("unpaired windows need both a fresh heartbeat and an unexpired pairing code", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const confirmation = await openStudio(base, "Waiting for confirmation");
  const approved = await openStudio(base, "Waiting for token exchange");
  const direct = await openDirect(base, "Waiting for a direct authenticated request");
  const confirmationFlow = await authorize(base, confirmation.code);
  const { request } = await tokenRequest(base, await authorize(base, approved.code));
  for (let i = 3; i < 64; i++) await openStudio(base, `Waiting window ${i}`);
  for (const authMode of ["oauth", "direct"]) {
    assert.equal((await connectStudio(studioRequest(base, allowedOrigin), "Overflow", { authMode })).status, 429);
  }

  t.mock.timers.tick(34_999);
  const held = await holdMcpBody(server, base, direct.authorization, "initialize");
  t.mock.timers.tick(1);
  assert.equal(await held(), 401);
  assert.equal((await confirmationFlow.approve({ confirm: "yes" })).status, 400);
  assert.equal((await request()).status, 400);
  assert.equal((await confirmation.post("poll")).status, 410);
  assert.equal((await approved.post("poll")).status, 410);
  await assertInvalidToken(await mcp(base, direct.authorization, "initialize"));
  assert.equal((await direct.post("poll")).status, 410);
  const live = await openStudio(base, "Fresh replacement");
  assert.equal((await live.post("poll")).status, 200);
  const startedAt = Date.now();
  for (let elapsed = 30_000; elapsed <= 270_000; elapsed += 30_000) {
    t.mock.timers.tick(startedAt + elapsed - Date.now());
    const bodyRead = nextRequestBody(server);
    const waiting = live.post("poll");
    await bodyRead;
    t.mock.timers.tick(8_000);
    assert.deepEqual(await (await waiting).json(), { status: "waiting" });
  }
  const stillPending = await authorize(base, live.code);
  assert.equal(stillPending.preview.status, 200);
  const { request: exchangeAtDeadline } = await tokenRequest(base, stillPending);
  t.mock.timers.tick(live.expiresAt - Date.now());
  assert.equal((await exchangeAtDeadline()).status, 400);
  assert.equal((await live.post("poll")).status, 410);
});

test("heartbeat loss settles in-flight calls and keeps receipts on their original 120 second deadline", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openStudio(base, "Editing");
  const grant = await exchange(base, await authorize(base, studio.code));
  const completed = { opId: "completed-edit", previewId: "finished-preview" };
  const receipt = { opId: completed.opId, changed: 8, status: "committed", replayed: false };
  const [applied] = await Promise.all([callTool(base, grant, "edit_commit", completed), dispatch(studio, { receipt })]);
  assert.deepEqual(applied, { receipt });

  const exporting = { domain: "project", action: "export", args: { format: "schem", revision: 0, download: true, opId: "in-flight" } };
  const bodyRead = nextRequestBody(server);
  const write = callTool(base, grant, "domain_call", exporting);
  await bodyRead;
  t.mock.timers.tick(2_000);
  const delivered = await (await studio.post("poll")).json();
  assert.deepEqual(delivered.call, { id: delivered.call.id, name: "domain_call", args: exporting });
  assert.equal(delivered.startBy, testEpoch + 37_000);
  t.mock.timers.tick(3_000);
  const redelivered = await (await studio.post("poll")).json();
  assert.deepEqual(redelivered, { ...delivered, startBy: testEpoch + 40_000 });

  const pollBody = nextRequestBody(server);
  const heldPoll = studio.post("poll");
  await pollBody;
  const read = callTool(base, grant, "scene_state");
  const readDelivery = await (await heldPoll).json();
  assert.deepEqual(readDelivery.call, { id: readDelivery.call.id, name: "scene_state", args: {} });
  assert.equal(readDelivery.startBy, Date.now() + 25_000);
  const queuedBody = nextRequestBody(server);
  const queued = callTool(base, grant, "edit_commit", { opId: "never-delivered", previewId: "queued-preview" });
  await queuedBody;

  t.mock.timers.setTime(redelivered.startBy - 1);
  assert.equal((await fetch(base + "/health")).status, 200);
  t.mock.timers.tick(1);
  const late = { id: delivered.call.id, result: { receipt: { opId: exporting.args.opId, status: "committed" } } };
  assert.equal((await studio.post("result", late)).status, 410);
  const [lostWrite, lostRead, lostQueued] = await Promise.all([write, read, queued]);
  assert.equal(lostWrite.error.code, "result_unknown");
  assert.equal(lostRead.error.code, "studio_unavailable");
  assert.equal(lostQueued.error.code, "studio_unavailable");
  assert.equal((await callTool(base, grant, "edit_commit", completed)).receipt.replayed, true);
  assert.deepEqual(await callTool(base, grant, "edit_receipt", { opId: completed.opId }), receipt);
  assert.equal((await callTool(base, grant, "edit_commit", { ...completed, previewId: "conflicting-preview" })).error.code, "op_id_conflict");
  assert.equal((await callTool(base, grant, "domain_call", exporting)).error.code, "studio_unavailable");

  const offlineAt = Date.now();
  const resumed = await (await studio.post("poll")).json();
  assert.deepEqual(resumed, { status: "connected", expiresAt: delivered.expiresAt });
  assert.equal((await studio.post("result", late)).status, 204);
  t.mock.timers.tick(1);
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await callTool(base, grant, "edit_receipt", { opId: exporting.args.opId })).error.code, "window_closed");
  t.mock.timers.setTime(offlineAt + 119_999);
  assert.deepEqual(await callTool(base, grant, "edit_receipt", { opId: completed.opId }), receipt);
  t.mock.timers.tick(1);
  assert.equal((await callTool(base, grant, "edit_receipt", { opId: completed.opId })).error.code, "window_closed");
});

test("a claimed direct grant resumes its lease and keeps the original offline receipt deadline", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openDirect(base, "Sleeping direct Studio");
  const { authorization, expiresAt } = studio;
  const call = (name, args) => callTool(base, authorization, name, args);
  const completed = { opId: "completed-direct", previewId: "finished-preview" };
  const receipt = { opId: completed.opId, status: "committed", replayed: false };
  const [applied] = await Promise.all([call("edit_commit", completed), dispatch(studio, { receipt })]);
  assert.deepEqual(applied, { receipt });
  const exporting = { domain: "project", action: "export", args: { format: "schem", revision: 0, download: true, opId: "direct-export" } };
  const bodyRead = nextRequestBody(server);
  const write = call("domain_call", exporting);
  await bodyRead;
  const delivered = await (await studio.post("poll")).json();
  assert.equal(delivered.startBy, testEpoch + 35_000);
  assert.deepEqual(delivered.call.args, exporting);
  t.mock.timers.tick(34_999);
  assert.equal((await mcp(base, authorization, "ping")).status, 200);
  t.mock.timers.tick(1);
  const late = { id: delivered.call.id, result: { receipt: { opId: exporting.args.opId, status: "committed" } } };
  assert.equal((await studio.post("result", late)).status, 410);
  assert.equal((await write).error.code, "result_unknown");
  assert.deepEqual(await call("edit_receipt", { opId: completed.opId }), receipt);
  assert.equal((await call("edit_commit", completed)).receipt.replayed, true);
  assert.equal((await call("edit_commit", { ...completed, previewId: "changed" })).error.code, "op_id_conflict");
  assert.equal((await call("edit_receipt", { opId: exporting.args.opId })).error.code, "studio_unavailable");
  assert.equal((await call("domain_call", exporting)).error.code, "studio_unavailable");

  t.mock.timers.tick(1);
  assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt });
  assert.equal((await studio.post("result", late)).status, 204);
  const [fresh] = await Promise.all([call("scene_state"), dispatch(studio, { name: "Resumed" })]);
  assert.deepEqual(fresh, { name: "Resumed" });
  t.mock.timers.setTime(delivered.startBy + 119_999);
  assert.deepEqual(await call("edit_receipt", { opId: completed.opId }), receipt);
  t.mock.timers.tick(1);
  assert.equal((await call("edit_receipt", { opId: completed.opId })).error.code, "studio_unavailable");
  assert.equal((await call("edit_commit", completed)).error.code, "studio_unavailable");
});

test("closing a direct window revokes held requests, tools and receipts and settles delivered writes", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openDirect(base, "Closing direct Studio");
  const { authorization } = studio;
  const call = (name, args) => callTool(base, authorization, name, args);
  const completed = { opId: "old-receipt", previewId: "previous-preview" };
  await Promise.all([call("edit_commit", completed), dispatch(studio, { receipt: { opId: completed.opId } })]);
  const bodyRead = nextRequestBody(server);
  const pending = call("edit_commit", { opId: "pending-at-close", previewId: "another-preview" });
  await bodyRead;
  const { call: delivered } = await (await studio.post("poll")).json();
  const held = await holdMcpBody(server, base, authorization, "tools/list");
  assert.equal((await studio.post("close")).status, 204);
  assert.equal(await held(), 401);
  assert.equal((await pending).error.code, "result_unknown");
  assert.equal((await studio.post("result", { id: delivered.id, result: { receipt: { opId: "pending-at-close" } } })).status, 410);
  assert.equal((await studio.post("poll")).status, 410);
  for (const method of ["ping", "tools/list", "server/discover"]) {
    await assertInvalidToken(await mcp(base, authorization, method, {}, modern));
  }
  for (const [name, args] of [["domain_describe", {}], ["edit_receipt", { opId: completed.opId }], ["edit_commit", completed]]) {
    await assertInvalidToken(await mcp(base, authorization, "tools/call", { name, arguments: args }));
  }
});

test("redelivery cannot extend a long call beyond its original request timeout", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openStudio(base, "Long export");
  const grant = await exchange(base, await authorize(base, studio.code));
  const bodyRead = nextRequestBody(server);
  const pending = callTool(base, grant, "domain_call", { domain: "project", action: "export", args: { format: "schem", revision: 0 } });
  await bodyRead;
  const first = await (await studio.post("poll")).json();
  assert.equal(first.startBy, testEpoch + 35_000);
  for (const [elapsed, deadline] of [[30_000, 65_000], [60_000, 95_000], [90_000, 120_000], [119_999, 120_000]]) {
    t.mock.timers.setTime(testEpoch + elapsed);
    assert.deepEqual(await (await studio.post("poll")).json(), { ...first, startBy: testEpoch + deadline });
  }
  t.mock.timers.tick(1);
  assert.equal((await studio.post("result", { id: first.call.id, result: {} })).status, 204);
  assert.equal((await pending).error.code, "studio_timeout");
});

const renderPng = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
const rendered = revision => ({ revision, previewId: null, image: { mimeType: "image/png", data: renderPng } });

async function deliverRender(server, studio, call, args) {
  const bodyRead = nextRequestBody(server);
  const pending = call("scene_render", args);
  await bodyRead;
  const delivery = await (await studio.post("poll")).json();
  assert.deepEqual(delivery.call.args, args);
  return { pending, delivery };
}

test("render finish deadlines survive heartbeat renewal and redelivery", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openDirect(base, "Render deadlines");
  const call = (name, args) => callTool(base, studio.authorization, name, args);
  const first = await deliverRender(server, studio, call, { source: "scene", revision: 0 });
  assert.equal(first.delivery.startBy, testEpoch + 35_000);
  assert.equal(first.delivery.finishBy, testEpoch + 120_000);
  for (const elapsed of [30_000, 60_000, 90_000, 119_999]) {
    t.mock.timers.setTime(testEpoch + elapsed);
    const heartbeat = await studio.post("poll");
    assert.equal(heartbeat.headers.get("X-Voxel-Lease-Until"), String(testEpoch + elapsed + 35_000));
    assert.equal(heartbeat.headers.get("Access-Control-Expose-Headers"), "X-Voxel-Lease-Until");
    assert.deepEqual(await heartbeat.json(), {
      ...first.delivery, startBy: testEpoch + Math.min(elapsed + 35_000, 120_000),
    });
  }
  assert.equal((await studio.post("result", { id: first.delivery.call.id, result: rendered(0) })).status, 204);
  assert.equal((await first.pending).revision, 0);

  const direction = await deliverRender(server, studio, call, { source: "direction", direction: "isometric" });
  assert.equal(direction.delivery.finishBy, Date.now() + 25_000);
  const viewport = await deliverRender(server, studio, call, { source: "viewport", revision: 0, download: true, opId: "expires" });
  assert.equal(viewport.delivery.finishBy, Date.now() + 120_000);
  t.mock.timers.setTime(direction.delivery.finishBy);
  const renewed = await (await studio.post("poll")).json();
  assert.equal(renewed.call.id, viewport.delivery.call.id);
  assert.equal(renewed.finishBy, viewport.delivery.finishBy);
  assert.equal((await direction.pending).error.code, "studio_timeout");
  for (const elapsed of [55_000, 85_000, 115_000, 119_999]) {
    t.mock.timers.setTime(viewport.delivery.finishBy - 120_000 + elapsed);
    await studio.post("poll");
  }
  t.mock.timers.tick(1);
  const next = await deliverRender(server, studio, call, { source: "viewport", revision: 0 });
  assert.equal((await viewport.pending).error.code, "result_unknown");
  assert.equal((await studio.post("result", { id: next.delivery.call.id, result: rendered(0) })).status, 204);
  assert.equal((await next.pending).revision, 0);
});

test("render download receipts retain compact metadata and replay offline", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openStudio(base, "Render receipts");
  const grant = await exchange(base, await authorize(base, studio.code));
  const args = { source: "viewport", revision: 1, download: true, opId: "compact-render-png" };
  const call = (name, args) => callTool(base, grant, name, args);
  const result = { ...rendered(1), filename: "render.png", downloaded: true,
    receipt: { opId: args.opId, status: "committed", replayed: false } };
  const originalSet = Map.prototype.set;
  let retained;
  t.mock.method(Map.prototype, "set", function (key, value) {
    if (key === args.opId) retained = this;
    return originalSet.call(this, key, value);
  });
  const bodyRead = nextRequestBody(server);
  const reply = mcp(base, grant, "tools/call", { name: "scene_render", arguments: args });
  await bodyRead;
  const { id } = (await (await studio.post("poll")).json()).call;
  const post = () => studio.post("result", { id, result });
  assert.equal((await post()).status, 204);
  const first = (await (await reply).json()).result;
  assert.deepEqual(first.content[0], { type: "image", ...result.image });
  assert.equal((await post()).status, 204);
  const { image, ...metadata } = result;
  assert.deepEqual(retained.get(args.opId).result, { ...metadata, replayed: true });

  t.mock.timers.tick(35_000);
  const offline = await call("scene_render", args);
  assert.deepEqual(offline, { ...metadata, replayed: true, receipt: { ...metadata.receipt, replayed: true } });
  assert.deepEqual(await call("edit_receipt", { opId: args.opId }), metadata.receipt);
  assert.equal((await call("scene_render", { ...args, revision: 2 })).error.code, "op_id_conflict");

  const other = await openDirect(base, "Other Studio");
  const next = await deliverRender(server, other, (name, args) => callTool(base, other.authorization, name, args),
    { source: "viewport", revision: 1 });
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await other.post("result", { id: next.delivery.call.id, result: rendered(1) })).status, 204);
  assert.equal((await next.pending).revision, 1);
});

test("render calls settle on lease loss, a project switch, or closure of their pairing only", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openStudio(base, "Open project");
  const grant = await exchange(base, await authorize(base, studio.code));
  const call = (name, args) => callTool(base, grant, name, args);
  const args = { source: "viewport", revision: 0 };
  const lapsed = await deliverRender(server, studio, call, args);
  t.mock.timers.tick(35_000);
  assert.equal((await fetch(base + "/health")).status, 200);
  assert.equal((await lapsed.pending).error.code, "studio_unavailable");
  assert.equal((await studio.post("poll")).status, 200);

  const switched = await deliverRender(server, studio, call, { ...args, download: true, opId: "old-project-png" });
  const select = { domain: "project", action: "select", args: {
    id: "next", opId: "select", guards: { projectId: "first", revision: 0, contextRevision: 0 },
  } };
  const switchResult = { switched: true, name: "Next project" };
  await Promise.all([call("domain_call", select), dispatch(studio, switchResult)]);
  assert.equal((await switched.pending).error.code, "result_unknown");
  assert.equal((await studio.post("result", { id: switched.delivery.call.id, result: rendered(0) })).status, 204);

  const second = await openDirect(base, "Other window");
  const secondCall = (name, args) => callTool(base, second.authorization, name, args);
  const stillOpen = await deliverRender(server, second, secondCall, args);
  const closing = await deliverRender(server, studio, call, args);
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await closing.pending).error.code, "window_closed");
  assert.equal((await second.post("result", { id: stillOpen.delivery.call.id, result: rendered(0) })).status, 204);
  assert.equal((await stillOpen.pending).revision, 0);
});

test("a call that expires in the queue has no poll delivery", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openStudio(base, "Fresh Studio");
  const grant = await exchange(base, await authorize(base, studio.code));
  const bodyRead = nextRequestBody(server);
  const pending = callTool(base, grant, "edit_commit", { opId: "expired", previewId: "stale-preview" });
  await bodyRead;
  t.mock.timers.tick(25_000);
  assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt: testEpoch + fourHours });
  assert.equal((await pending).error.code, "studio_timeout");
});

test("MCP discovery and window-scoped receipt replay work across both wire versions", async t => {
  const { base } = await startRelay(t);
  const studioA = await openStudio(base, "Cabin A");
  const studioB = await openStudio(base, "Cabin B");
  const authorizationA = await exchange(base, await authorize(base, studioA.code));
  const authorizationB = await exchange(base, await authorize(base, studioB.code));

  const legacy = await mcp(base, authorizationA, "initialize", { protocolVersion: "2025-11-25", capabilities: {} });
  assert.equal((await legacy.json()).result.protocolVersion, "2025-11-25");
  const discovery = await mcp(base, authorizationA, "server/discover", {}, modern);
  assert.deepEqual((await discovery.json()).result.supportedVersions, [modern]);
  const items = await mcp(base, authorizationA, "tools/list", {}, modern);
  const listedTools = (await items.json()).result.tools;
  const names = listedTools.map(tool => tool.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, ["scene_state", "scene_selection", "scene_context", "scene_read_blocks", "scene_parts", "scene_inspect",
    "scene_render", "edit_preview", "edit_commit", "edit_discard", "edit_receipt", "domain_describe", "domain_call"]);
  const definition = name => listedTools.find(tool => tool.name === name);
  assert.equal(definition("scene_parts").annotations.readOnlyHint, true);
  assert.equal(definition("scene_state").annotations.readOnlyHint, true);
  assert.equal(definition("scene_read_blocks").inputSchema.oneOf[0].properties.positions.maxItems, 64);
  assert.equal(definition("edit_preview").inputSchema.oneOf[1].properties.edit.properties.edits.maxItems, 128);
  assert.equal(definition("edit_commit").annotations.destructiveHint, true);
  assert.deepEqual(definition("domain_call").annotations, {
    readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
  });
  assert.equal((await (await mcp(base, authorizationA, "tools/call", { name: "system_exec" }, modern)).json()).error.code, -32602);

  const call = (authorization, name, args = {}) => mcp(base, authorization, "tools/call", { name, arguments: args }, modern);
  const args = { opId: randomUUID(), previewId: "candidate-1" };
  const receipt = { receipt: { opId: args.opId, changed: 109, status: "committed", replayed: false } };
  const [applied, studioCall] = await Promise.all([
    call(authorizationA, "edit_commit", args).then(response => response.json()), dispatch(studioA, receipt),
  ]);
  assert.equal(studioCall.name, "edit_commit");
  assert.deepEqual(applied.result.structuredContent, receipt);

  const pendingArgs = { opId: randomUUID(), previewId: "candidate-2" };
  const pending = call(authorizationA, "edit_commit", pendingArgs).then(response => response.json());
  let delivered;
  while (!delivered) ({ call: delivered } = await (await studioA.post("poll")).json());
  assert.deepEqual(delivered.args, pendingArgs);
  assert.equal((await studioA.post("close")).status, 204);
  assert.equal((await pending).result.structuredContent.error.code, "result_unknown");
  assert.equal((await call(authorizationA, "edit_commit", pendingArgs).then(response => response.json())).result.structuredContent.error.code, "window_closed");
  const replay = await call(authorizationA, "edit_commit", { previewId: args.previewId, opId: args.opId }).then(response => response.json());
  assert.deepEqual(replay.result.structuredContent, { receipt: { ...receipt.receipt, replayed: true } });
  const conflict = await call(authorizationA, "edit_commit", { ...args, previewId: "another" }).then(response => response.json());
  assert.equal(conflict.result.structuredContent.error.code, "op_id_conflict");
  const replayLookup = await call(authorizationA, "edit_receipt", { opId: args.opId }).then(response => response.json());
  assert.deepEqual(replayLookup.result.structuredContent, receipt.receipt);
  const denied = await call(authorizationA, "scene_selection").then((response) => response.json());
  assert.equal(denied.result.structuredContent.error.code, "window_closed");

  const [readB, studioCallB] = await Promise.all([
    call(authorizationB, "scene_selection").then((response) => response.json()), dispatch(studioB, { project: "B" }),
  ]);
  assert.equal(studioCallB.name, "scene_selection");
  assert.deepEqual(readB.result.structuredContent, { project: "B" });

  const independent = { receipt: { ...receipt.receipt, changed: 12 } };
  const [appliedB] = await Promise.all([
    call(authorizationB, "edit_commit", args).then(response => response.json()), dispatch(studioB, independent),
  ]);
  assert.deepEqual(appliedB.result.structuredContent, independent);
  assert.equal((await studioB.post("close")).status, 204);
  const lookupB = await call(authorizationB, "edit_receipt", { opId: args.opId }).then(response => response.json());
  assert.deepEqual(lookupB.result.structuredContent, independent.receipt);
  const lookupA = await call(authorizationA, "edit_receipt", { opId: args.opId }).then(response => response.json());
  assert.deepEqual(lookupA.result.structuredContent, receipt.receipt);
});

test("project handoff drops old cached receipts and does not cache a late result from the previous project", async t => {
  const { base } = await startRelay(t);
  const studio = await openStudio(base, "Before");
  const authorization = await exchange(base, await authorize(base, studio.code));
  const call = (name, args) => mcp(base, authorization, "tools/call", { name, arguments: args }).then(response => response.json());
  const receipt = opId => ({ opId, status: "committed", replayed: false });
  const original = { opId: "before", previewId: "preview-before" };
  const [applied] = await Promise.all([
    call("edit_commit", original), dispatch(studio, { receipt: receipt(original.opId) }),
  ]);
  assert.deepEqual(applied.result.structuredContent.receipt, receipt(original.opId));
  const late = { opId: "late", previewId: "preview-late" };
  const pending = call("edit_commit", late);
  const delivered = (await (await studio.post("poll")).json()).call;
  assert.deepEqual(delivered.args, late);
  const switchArgs = { id: "after", opId: "switch", guards: { projectId: "before", revision: 2, contextRevision: 1 } };
  const [switched] = await Promise.all([
    call("domain_call", { domain: "project", action: "select", args: switchArgs }),
    dispatch(studio, { switched: true, name: "After", receipt: receipt(switchArgs.opId) }),
  ]);
  assert.equal(switched.result.structuredContent.switched, true);
  assert.equal((await studio.post("result", { id: delivered.id, result: { receipt: receipt(late.opId) } })).status, 204);
  assert.deepEqual((await pending).result.structuredContent.receipt, receipt(late.opId));
  assert.equal((await studio.post("close")).status, 204);
  for (const opId of [original.opId, late.opId]) {
    const result = await call("edit_receipt", { opId });
    assert.equal(result.result.structuredContent.error.code, "window_closed");
  }
  assert.deepEqual((await call("edit_receipt", { opId: switchArgs.opId })).result.structuredContent, receipt(switchArgs.opId));
});

test("direct grants follow controlled create, select and delete handoffs with generation-scoped receipts", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openDirect(base, "Before");
  const call = (name, args) => callTool(base, studio.authorization, name, args);
  assert.ok(Array.isArray((await call("domain_describe", {})).items));
  assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt: studio.expiresAt });
  const receipt = opId => ({ opId, status: "committed", replayed: false });
  const guards = { projectId: "before", revision: 2, contextRevision: 1 };
  const action = (action, args) => call("domain_call", { domain: "project", action, args });
  const create = { name: "Created", opId: "created", guards };
  const select = { id: "selected", opId: "selected", guards };
  const remove = { id: "deleted", name: "Deleted", opId: "deleted", guards };
  const late = { opId: "late-direct", previewId: "preview-before" };
  const bodyRead = nextRequestBody(server);
  const pending = call("edit_commit", late);
  await bodyRead;
  const { call: delivered } = await (await studio.post("poll")).json();
  assert.deepEqual(delivered.args, late);

  for (const [name, args] of [["create", create], ["select", select], ["delete", remove]]) {
    const result = { switched: true, name, receipt: receipt(args.opId) };
    const [switched] = await Promise.all([action(name, args), dispatch(studio, result)]);
    assert.deepEqual(switched, result);
    const [read] = await Promise.all([call("scene_state"), dispatch(studio, { project: name })]);
    assert.deepEqual(read, { project: name });
  }
  assert.equal((await studio.post("result", { id: delivered.id, result: { receipt: receipt(late.opId) } })).status, 204);
  assert.deepEqual(await pending, { receipt: receipt(late.opId) });
  const unchanged = { switched: false };
  const [same] = await Promise.all([action("select", { ...select, opId: "same" }), dispatch(studio, unchanged)]);
  assert.deepEqual(same, unchanged);

  t.mock.timers.tick(35_000);
  for (const { opId } of [create, select, late]) {
    assert.equal((await call("edit_receipt", { opId })).error.code, "studio_unavailable");
  }
  assert.deepEqual(await call("edit_receipt", { opId: remove.opId }), receipt(remove.opId));
});

test("inspection arguments are strict and valid calls reach the paired Studio", async (t) => {
  const { base } = await startRelay(t);
  const studio = await openStudio(base, "Inspection");
  const authorization = await exchange(base, await authorize(base, studio.code));
  const call = (name, args) => mcp(base, authorization, "tools/call", { name, arguments: args }, modern).then((response) => response.json());
  const position = { x: 0, y: 1, z: 2 };

  for (const args of [{}, { positions: [] }, { positions: Array(65).fill(position) }, { positions: [position], range: {} },
    { positions: [{ ...position, y: 0.5 }] }, { positions: [{ ...position, y: Number.MAX_SAFE_INTEGER + 1 }] },
    { positions: [{ x: 0, y: 1 }] }, { positions: [{ ...position, outsideSelection: true }] }]) {
    assert.equal((await call("scene_read_blocks", args)).error.code, -32602);
  }
  assert.equal((await call("scene_state", { projectId: "another-project" })).error.code, -32602);
  assert.equal((await call("scene_state", null)).error.code, -32602);

  const result = { projectId: "paired", blocks: [{ position, state: "minecraft:stone" }] };
  const [reply, request] = await Promise.all([call("scene_read_blocks", { positions: [position] }), dispatch(studio, result)]);
  assert.deepEqual(request.args, { positions: [position] });
  assert.equal(request.name, "scene_read_blocks");
  assert.deepEqual(reply.result.structuredContent, result);
});

test("idle exit preserves a second Studio window and stops after the final lease closes", async (t) => {
  const relay = await startRelay(t, { idleExitMs: 125 });
  const first = await openStudio(relay.base, "Cabin A");
  const second = await openStudio(relay.base, "Cabin B");
  assert.equal((await first.post("close")).status, 204);
  await new Promise((resolve) => setTimeout(resolve, 275));
  assert.equal((await fetch(relay.base + "/health")).status, 200);
  const closed = once(relay.server, "close");
  assert.equal((await second.post("close")).status, 204);
  await closed;
  assert.equal(relay.server.listening, false);
});

test("the CLI without flags ignores stdin EOF and --idle-exit retains its five minute timeout", { timeout: 5_000 }, async t => {
  const standalone = await startRelayCli(t);
  standalone.child.stdin.end();
  await standalone.advance(600_000);
  assert.equal((await fetch(standalone.base + "/health")).status, 200);

  const idle = await startRelayCli(t, "--idle-exit");
  idle.child.stdin.end();
  await idle.advance(298_000);
  assert.equal((await fetch(idle.base + "/health")).status, 200);
  await idle.advance(2_000);
  await idle.expectExit();
});

test("--parent-stdin keeps an idle relay listening until EOF even with an offline grant", { timeout: 5_000 }, async t => {
  const cli = await startRelayCli(t, "--parent-stdin", "--idle-exit");
  const studio = await openStudio(cli.base, "Offline desktop");
  const grant = await exchange(cli.base, await authorize(cli.base, studio.code));
  cli.child.stdin.write("ignored\n");
  await cli.advance(356_000);
  assert.equal((await fetch(cli.base + "/health")).status, 200);
  assert.equal((await callTool(cli.base, grant, "scene_state")).error.code, "studio_unavailable");
  cli.child.stdin.end();
  // No clock advance is needed for an idle child to exit on EOF.
  await cli.expectExit();
});

test("a closed parent stream triggers shutdown without an end event", { timeout: 5_000 }, async t => {
  const parentStdin = new PassThrough();
  const { server } = await startRelay(t, { parentStdin });
  const closed = once(server, "close");
  parentStdin.destroy();
  await closed;
  assert.equal(parentStdin.readableEnded, false);
});

test("--parent-stdin drains an existing Studio and its receipt on EOF", { timeout: 5_000 }, async t => {
  const cli = await startRelayCli(t, "--parent-stdin");
  const studio = await openStudio(cli.base, "Borrowing desktop");
  const grant = await exchange(cli.base, await authorize(cli.base, studio.code));
  cli.child.stdin.end();
  const probe = studioRequest(cli.base, allowedOrigin);
  let status;
  do {
    status = (await probe.post("connect")).status;
    if (status === 400) await delay(10);
  } while (status === 400 && !t.signal.aborted);
  assert.equal(status, 503);
  assert.equal((await connectStudio(probe, "New window")).status, 503);

  const args = { opId: "before-exiting", previewId: "candidate" };
  const receipt = { opId: args.opId, changed: 3, status: "committed", replayed: false };
  const [completed] = await Promise.all([callTool(cli.base, grant, "edit_commit", args), dispatch(studio, { receipt })]);
  assert.deepEqual(completed, { receipt });
  assert.equal((await studio.post("close")).status, 204);
  await cli.advance(118_000);
  assert.deepEqual(await callTool(cli.base, grant, "edit_receipt", { opId: args.opId }), receipt);
  await cli.advance(2_000);
  await cli.expectExit();
});

test("parent EOF allows an active direct Studio to drain and releases its receipt on close", { timeout: 5_000 }, async t => {
  const cli = await startRelayCli(t, "--parent-stdin");
  const studio = await openDirect(cli.base, "Borrowing desktop");
  const edit = { opId: "direct-before-exiting", previewId: "candidate" };
  const receipt = { opId: edit.opId, status: "committed", replayed: false };
  const [completed] = await Promise.all([
    callTool(cli.base, studio.authorization, "edit_commit", edit), dispatch(studio, { receipt }),
  ]);
  assert.deepEqual(completed, { receipt });
  cli.child.stdin.end();
  const probe = studioRequest(cli.base, allowedOrigin);
  let response;
  // A malformed probe cannot register a window while EOF is still in flight.
  do {
    response = await probe.post("connect");
    if (response.status === 400) await delay(10);
  } while (response.status === 400 && !t.signal.aborted);
  assert.equal(response.status, 503);
  assert.equal((await connectStudio(probe, "Too late", { authMode: "direct" })).status, 503);
  assert.equal((await studio.post("close")).status, 204);
  await cli.advance(2_000);
  await cli.expectExit();
});

test("a direct Bearer cannot be recovered after the relay restarts at the same address", async t => {
  const relay = await startRelay(t);
  // A pooled connection from the old process could otherwise mask the new relay's response.
  relay.server.prependListener("request", (_req, res) => res.setHeader("Connection", "close"));
  const old = await openDirect(relay.base, "Before restart");
  assert.equal((await mcp(relay.base, old.authorization, "ping")).status, 200);
  await closeTestRelay(relay);

  const { createRelay } = await import("./server.mjs");
  const replacement = createRelay({ port: Number(new URL(relay.base).port) });
  const listening = once(replacement.server, "listening");
  t.after(() => closeTestRelay(replacement));
  replacement.listen();
  await listening;
  await assertInvalidToken(await mcp(relay.base, old.authorization, "tools/list"));
  assert.equal((await old.post("poll")).status, 410);
  const fresh = await openDirect(relay.base, "After restart");
  assert.equal((await mcp(relay.base, fresh.authorization, "ping")).status, 200);
});

test("every advertised tool has a schema-valid argument example", async () => {
  const { tools, argumentErrorDetails, validArguments } = await import("./tools.mjs");
  for (const { name } of tools) {
    const { example } = argumentErrorDetails(name, null);
    assert.ok(validArguments(name, example), name);
  }
});

test("Relay classifies transferred and mutating variants at delivery", async t => {
  const { default: { calls } } = await import("../../tests/fixtures/provider-catalog.json", { with: { type: "json" } });
  const { base } = await startRelay(t);
  const cases = calls.filter(row => row.profile === "general" && row.valid &&
    ["navigation.redstone", "project.upload_chunk", "inbox.post", "scene_custom", "navigation.play_tour"].includes(row.leaf));
  assert.equal(cases.length, 7);
  for (const row of cases) {
    const studio = await openStudio(base, row.name);
    const token = await exchange(base, await authorize(base, studio.code));
    const pending = mcp(base, token, "tools/call", { name: row.name, arguments: row.args }).then(response => response.json());
    let call;
    while (!call) ({ call } = await (await studio.post("poll")).json());
    assert.deepEqual(call.args, row.args);
    assert.equal((await studio.post("close")).status, 204);
    const { result } = await pending;
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, row.effect === "read" ? "window_closed" : "result_unknown",
      row.name + " " + JSON.stringify(row.args));
  }
});

test("Relay binds validated mixed image content to the requested photo set", async t => {
  const { default: { pixelPayloads } } = await import("../../tests/fixtures/provider-catalog.json", { with: { type: "json" } });
  const { base } = await startRelay(t);
  const studio = await openStudio(base, "Reference images");
  const token = await exchange(base, await authorize(base, studio.code));
  const request = { name: "domain_call", arguments: { domain: "inbox", action: "images", args: { requestId: "r1" } } };
  const images = Object.entries(pixelPayloads).map(([format, data]) => ({ mimeType: "image/" + format, data }));
  const metadata = { requestId: "r1", text: "roof" };
  const round = async result => {
    const [answer, forwarded] = await Promise.all([
      mcp(base, token, "tools/call", request).then(response => response.json()), dispatch(studio, result),
    ]);
    assert.deepEqual(forwarded.args, request.arguments);
    return answer.result;
  };
  const answer = await round({ ...metadata, images });
  assert.deepEqual(answer.structuredContent, metadata);
  assert.deepEqual(answer.content, [{ type: "text", text: JSON.stringify(metadata) },
    ...images.map(image => ({ type: "image", ...image }))]);
  for (const invalid of [
    { ...metadata, requestId: "another", images },
    { ...metadata, images: [{ mimeType: "image/jpeg", data: pixelPayloads.png }] },
    { ...metadata, images: [{ mimeType: "image/png", data: "iVBORw0KGgp=" }] },
    { ...metadata, images: Array(5).fill(images[0]) },
  ]) {
    const rejected = await round(invalid);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.error.code, "invalid_images");
    assert.ok(rejected.content.every(item => item.type === "text"));
  }
});

test("Relay grants a larger result budget only to its delivered file call", async t => {
  const { base } = await startRelay(t);
  const studio = await openStudio(base, "Export");
  const token = await exchange(base, await authorize(base, studio.code));
  const queued = (name, args) => mcp(base, token, "tools/call", { name, arguments: args }).then(response => response.json());
  const next = async () => {
    let call;
    while (!call) ({ call } = await (await studio.post("poll")).json());
    return call;
  };
  const headers = id => ({ "x-voxel-lease": studio.lease, "x-voxel-call": id });
  const result = { format: "schem", base64: "AAEA".repeat(800_000) };
  const exported = queued("domain_call", { domain: "project", action: "export", args: { format: "schem", revision: 0 } });
  const exportCall = await next();
  const read = queued("scene_state", {});
  const readCall = await next();
  assert.equal((await studio.post("result", { id: readCall.id, result }, headers(readCall.id))).status, 413);
  assert.equal((await studio.post("result", { id: readCall.id, result }, headers(exportCall.id))).status, 400);
  assert.equal((await studio.post("result", { id: exportCall.id, result }, headers(exportCall.id))).status, 204);
  assert.equal((await studio.post("result", { id: readCall.id, result: { revision: 0 } }, headers(readCall.id))).status, 204);
  assert.deepEqual((await exported).result.structuredContent, result);
  assert.deepEqual((await read).result.structuredContent, { revision: 0 });
});

test("candidate PNGs and metadata-only download replays must match the requested binding", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base } = await startRelay(t);
  const studio = await openDirect(base, "Candidate downloads");
  const request = args => callTool(base, studio.authorization, "scene_render", args);
  const saved = [];
  for (const replayed of [false, true]) for (const candidateId of [undefined, "wrong", "active"]) {
    const opId = randomUUID();
    const args = { source: "scene", candidateId: "active", download: true, opId };
    const metadata = { revision: 3, candidateId, downloaded: true, filename: "cut.png", replayed,
      receipt: { opId, status: "committed", replayed } };
    const result = replayed ? metadata : { ...rendered(3), ...metadata };
    const [reply] = await Promise.all([request(args), dispatch(studio, result)]);
    if (candidateId === "active") assert.equal(reply.candidateId, candidateId);
    else assert.equal(reply.error.code, "invalid_view");
    saved.push([args, candidateId]);
  }
  t.mock.timers.tick(35_000);
  for (const [args, candidateId] of saved) {
    const replay = await request(args);
    if (candidateId !== "active") assert.equal(replay.error.code, "invalid_view");
    else assert.deepEqual([replay.candidateId, replay.replayed, replay.image], [candidateId, true, undefined]);
  }
});
