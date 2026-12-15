import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { closeTestRelay, startTestRelay, startTestWebRelay } from "../../tests/support/test-host.mjs";

const allowedOrigin = "http://127.0.0.1:4175";
const modern = "2026-07-28";
const redirect = "http://localhost:9999/callback";
const antigravityRedirect = "https://antigravity.google/oauth-callback";
const antigravityRegistration = {
  redirect_uris: [antigravityRedirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"],
  response_types: ["code"], client_name: "Google Antigravity",
};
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

async function startOAuthRelay(t) {
  const relay = await startTestWebRelay({ hostedOAuth: true });
  t.after(() => closeTestRelay(relay));
  return relay;
}

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");

  return port;
}

async function startRelayCli(t, ...flags) {
  const options = typeof flags[0] === "object" ? flags.shift() : {};
  const port = options.port ?? await freePort();
  // IPC only advances the test clock. It does not hold the child open.
  const clock = `import { mock } from "node:test";
    mock.timers.enable({ apis: ["Date", "setInterval"], now: ${testEpoch} });
    process.on("message", milliseconds => {
      mock.timers.tick(milliseconds);
      process.send("advanced");
    });
    process.channel.unref();`;
  const clockArgs = options.realTime ? [] : ["--import", "data:text/javascript," + encodeURIComponent(clock)];
  const child = spawn(process.execPath, [...clockArgs,
    fileURLToPath(new URL("./server.mjs", import.meta.url)), ...flags], {
    env: { ...process.env, VOXEL_RELAY_PORT: String(port) },
    stdio: options.realTime ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "ipc"],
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
  return { base, child, advance, expectExit, exited };
}

function jsonPost(base, path, body, headers = {}) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

function studioRequest(base, origin, lease = randomUUID()) {
  return { lease, post: (path, data = {}, headers = {}) => jsonPost(base, "/studio/" + path,
    { lease, ...data }, { Origin: origin, ...headers }) };
}

function connectStudio(studio, projectTitle, options) {
  return studio.post("connect", { protocol: 2, expectedMode: "oauth", sessionId: randomUUID(), projectId: randomUUID(), projectTitle, ...options });
}

async function openStudio(base, projectTitle, origin = base) {
  const studio = studioRequest(base, origin);
  const response = await connectStudio(studio, projectTitle);
  assert.equal(response.status, 201);
  return { ...studio, ...await response.json() };
}

async function openLocal(base, projectTitle, origin = allowedOrigin, options) {
  const studio = studioRequest(base, origin);
  const response = await connectStudio(studio, projectTitle, { expectedMode: "local", ...options });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["leaseUntil", "mode", "status"]);
  assert.equal(body.mode, "local");
  assert.equal(body.status, "connected");
  return { ...studio, ...body };
}

async function openTestWindow(base, projectTitle, mode) {
  if (mode === "local") return openLocal(base, projectTitle);
  const studio = await openStudio(base, projectTitle);
  return { ...studio, authorization: await exchange(base, await authorize(base, studio.code)) };
}

function registerOAuth(base, body, headers = {}) {
  return fetch(base + "/register", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual",
  });
}

async function registerClient(base, body) {
  const response = await registerOAuth(base, body);
  assert.equal(response.status, 201);
  return response.json();
}

async function authorizationFlow(base, options = {}) {
  const selected = options.redirect ?? redirect;
  const client = options.client ?? await registerClient(base, options.registration ?? {
    client_name: "Acceptance", redirect_uris: [selected], token_endpoint_auth_method: "none",
  });
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = options.state === undefined ? randomUUID() : options.state;
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: selected, response_type: "code", code_challenge: challenge,
    code_challenge_method: "S256", resource: base + "/mcp" });
  if (state !== null) params.set("state", state);
  if (!options.omitScope) params.set("scope", "studio");
  return { state, verifier, client, params, redirect: selected };
}

function getAuthorization(base, params, headers) {
  return fetch(base + "/authorize?" + params, { headers, redirect: "manual" });
}

function postAuthorization(base, body, headers = {}) {
  return fetch(base + "/authorize", {
    method: "POST", headers: { ...formHeaders, Origin: base, ...headers }, body: new URLSearchParams(body), redirect: "manual",
  });
}

async function openAuthorization(base, flow) {
  const browser = await getAuthorization(base, flow.params);
  assert.equal(browser.status, 200);
  const match = (await browser.text()).match(/name="txn" value="([^"]+)"/);
  assert.ok(match, "authorization form has a transaction field");
  const [, txn] = match;
  return { ...flow, initial: browser, approve: body => postAuthorization(base, { txn, ...body }) };
}

async function authorize(base, pairing, options) {
  const flow = await openAuthorization(base, await authorizationFlow(base, options));
  return { ...flow, preview: await flow.approve({ pairing }) };
}

function assertCallback(base, flow, response) {
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(response.headers.has("location"), "redirect response has a Location");
  const callback = new URL(response.headers.get("location"));
  const selected = new URL(flow.redirect);
  assert.equal(callback.origin, selected.origin);
  assert.equal(callback.pathname, selected.pathname);
  assert.equal(callback.hash, "");
  for (const key of new Set(selected.searchParams.keys())) {
    assert.ok(JSON.stringify(callback.searchParams.getAll(key)) === JSON.stringify(selected.searchParams.getAll(key)),
      "selected callback query is preserved");
  }
  assert.ok(callback.searchParams.get("state") === (flow.state || null), "state matches the original value or is absent");
  assert.equal(callback.searchParams.get("iss"), base);
  return callback;
}

async function tokenRequest(base, flow, extraFields = {}) {
  const callback = assertCallback(base, flow, await flow.approve({ confirm: "yes", ...extraFields }));
  const code = callback.searchParams.get("code");
  assert.ok(code, "approval supplies a nonempty code");
  const params = new URLSearchParams({
    client_id: flow.client.client_id, redirect_uri: flow.redirect, code, grant_type: "authorization_code",
    code_verifier: flow.verifier, resource: base + "/mcp",
  });
  return { callback, params, request: (body = params) => postToken(base, body) };
}

function postToken(base, body, headers = {}) {
  return fetch(base + "/token", { method: "POST", headers: { ...formHeaders, ...headers }, body, redirect: "manual" });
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
  return new Promise(resolve => server.once("request", req => req.once("end", () => setImmediate(resolve))));
}

async function holdMcpBody(server, base, authorization) {
  const received = once(server, "request");
  const req = httpRequest(base + "/mcp", { method: "POST", headers: { ...(authorization && { Authorization: authorization }), "Content-Type": "application/json" } });
  const response = once(req, "response");
  response.catch(() => {}); // The test server may close before the held request finishes.
  req.flushHeaders();
  await received;
  return async (method, params, raw) => {
    req.end(raw ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    const [res] = await response;
    let body = "";
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body: JSON.parse(body) };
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

test("R1: Antigravity receives the same OAuth challenge and metadata across MCP versions", async t => {
  const { base } = await startOAuthRelay(t);
  const resourcePath = "/.well-known/oauth-protected-resource/mcp";
  for (const [method, params, version] of [
    ["server/discover", {}, modern], ["initialize", { protocolVersion: "2025-11-25", capabilities: {} }, "2025-11-25"],
  ]) {
    const response = await mcp(base, undefined, method, params, version);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
    assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${base}${resourcePath}", scope="studio"`);
  }
  const resource = await fetch(base + resourcePath, { redirect: "manual" });
  assert.equal(resource.status, 200);
  assert.deepEqual(await resource.json(), {
    resource: base + "/mcp", authorization_servers: [base], bearer_methods_supported: ["header"], scopes_supported: ["studio"],
  });
  const issuer = await fetch(base + "/.well-known/oauth-authorization-server", { redirect: "manual" });
  assert.equal(issuer.status, 200);
  assert.deepEqual(await issuer.json(), {
    issuer: base,
    authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", registration_endpoint: base + "/register",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code"], token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"], scopes_supported: ["studio"],
    client_id_metadata_document_supported: false, authorization_response_iss_parameter_supported: true,
  });
});

test("R2: DCR retains the exact Antigravity address and accepted loopback values", async t => {
  const { base } = await startOAuthRelay(t);
  const loopbacks = [redirect, "http://127.0.0.1:9998/callback?first=1", "http://[::1]:9997/callback"];
  const longLoopback = redirect.padEnd(500, "x");
  for (const [label, body] of [
    ["Antigravity payload", antigravityRegistration],
    ["different name", { ...antigravityRegistration, client_name: "Other client" }],
    ["missing name", { ...antigravityRegistration, client_name: undefined }],
    ...loopbacks.map((uri, index) => [`loopback ${index + 1}`, { redirect_uris: [uri] }]),
    ["mixed addresses", { redirect_uris: [...loopbacks, antigravityRedirect] }],
    ["eight addresses", { redirect_uris: Array.from({ length: 8 }, (_, index) => `${redirect}?index=${index}`) }],
    ["500 characters", { redirect_uris: [longLoopback] }],
  ]) {
    const response = await registerOAuth(base, body);
    assert.equal(response.status, 201, label);
    const client = await response.json();
    assert.ok(typeof client.client_id === "string" && client.client_id.length > 0, label);
    assert.deepEqual(client.redirect_uris, body.redirect_uris, label);
    assert.equal(client.client_name, body.client_name ?? "MCP Client", label);
    assert.equal(client.application_type, "native", label);
    assert.equal(client.token_endpoint_auth_method, "none", label);
    assert.deepEqual(client.grant_types, ["authorization_code"], label);
    assert.deepEqual(client.response_types, ["code"], label);
    assert.equal(Object.hasOwn(client, "client_secret"), false, label);
  }
});

async function assertOAuthError(response, status, error, label) {
  assert.equal(response.status, status, label);
  assert.equal(response.headers.has("location"), false, label);
  assert.equal((await response.json()).error, error, label);
}

test("R3: DCR rejects every redirect alias and any mixed invalid list", async t => {
  const { base } = await startOAuthRelay(t);
  const invalidUris = [
    ["other HTTPS", "https://example.com/callback"],
    ["remote agents", "https://antigravity.google.com/oauth/callback"],
    ["HTTP downgrade", "http://antigravity.google/oauth-callback"],
    ["other scheme", "ftp://antigravity.google/oauth-callback"],
    ["non-loopback HTTP", "http://example.com:9999/callback"],
    ["HTTPS loopback", "https://localhost:9999/callback"],
    ["scheme case", "HTTPS://antigravity.google/oauth-callback"],
    ["host case", "https://Antigravity.Google/oauth-callback"],
    ["subdomain", "https://app.antigravity.google/oauth-callback"],
    ["lookalike", "https://antigravlty.google/oauth-callback"],
    ["host suffix", "https://antigravity.google.example.com/oauth-callback"],
    ["host dot", "https://antigravity.google./oauth-callback"],
    ["username", "https://test@antigravity.google/oauth-callback"],
    ["password", "https://:test@antigravity.google/oauth-callback"],
    ["host in userinfo", "https://antigravity.google@example.com/oauth-callback"],
    ["explicit default HTTPS port", "https://antigravity.google:443/oauth-callback"],
    ["other HTTPS port", "https://antigravity.google:444/oauth-callback"],
    ["path case", "https://antigravity.google/OAuth-Callback"],
    ["missing path", "https://antigravity.google"],
    ["other path", "https://antigravity.google/oauth/callback"],
    ["path slash", "https://antigravity.google/oauth-callback/"],
    ["dot segment", "https://antigravity.google/./oauth-callback"],
    ["parent segment", "https://antigravity.google/x/../oauth-callback"],
    ["encoded path", "https://antigravity.google/%6Fauth-callback"],
    ["encoded separator", "https://antigravity.google%2Foauth-callback"],
    ["backslash", "https://antigravity.google\\oauth-callback"],
    ["empty query", "https://antigravity.google/oauth-callback?"],
    ["query", "https://antigravity.google/oauth-callback?x=1"],
    ["empty fragment", "https://antigravity.google/oauth-callback#"],
    ["fragment", "https://antigravity.google/oauth-callback#x"],
    ["leading space", " https://antigravity.google/oauth-callback"],
    ["trailing space", "https://antigravity.google/oauth-callback "],
    ["embedded tab", "https://antigravity.goo\tgle/oauth-callback"],
    ["embedded CR", "https://antigravity.goo\rgle/oauth-callback"],
    ["embedded LF", "https://antigravity.goo\ngle/oauth-callback"],
    ["control character", "https://antigravity.google/oauth-callback\u0001"],
    ["loopback missing port", "http://localhost/callback"],
    ["loopback default port", "http://127.0.0.1:80/callback"],
    ["loopback userinfo", "http://user:pass@[::1]:9999/callback"],
    ["loopback fragment", "http://localhost:9999/callback#x"],
    ["empty string", ""], ["null", null], ["number", 42], ["object", {}], ["invalid URL", "not a URL"],
    ["501 characters", redirect.padEnd(501, "x")],
  ];
  const invalidLists = [
    ...invalidUris.map(([label, uri]) => [label, [uri]]),
    ["missing field", undefined], ["scalar", antigravityRedirect], ["empty list", []],
    ["nine entries", Array(9).fill(antigravityRedirect)], ["mixed list", [redirect, antigravityRedirect, "https://example.com/callback"]],
  ];
  for (const [label, redirect_uris] of invalidLists) {
    const response = await registerOAuth(base, { ...antigravityRegistration, redirect_uris });
    await assertOAuthError(response, 400, "invalid_redirect_uri", label);
  }
  const response = await registerOAuth(base, { ...antigravityRegistration, token_endpoint_auth_method: "client_secret_post" });
  await assertOAuthError(response, 400, "invalid_client_metadata", "unsupported authentication method");
});

function withParam(params, key, value) {
  const updated = new URLSearchParams(params);
  if (value === undefined) updated.delete(key);
  else updated.set(key, value);
  return updated;
}

function assertLocalResponse(response, status, label) {
  assert.equal(response.status, status, label);
  assert.equal(response.headers.has("location"), false, label);
}

test("R4: authorization validates the exact client, redirect, scope, PKCE and resource", async t => {
  const { base } = await startOAuthRelay(t);
  const flow = await authorizationFlow(base, { redirect: antigravityRedirect });
  assertLocalResponse(await getAuthorization(base, flow.params), 200, "explicit scope");
  const otherClient = await registerClient(base, { redirect_uris: [redirect] });
  const optional = await authorizationFlow(base, { client: flow.client, redirect: antigravityRedirect, omitScope: true });
  assertLocalResponse(await getAuthorization(base, optional.params), 200, "implicit scope");
  for (const [label, value] of [["state boundary", "x".repeat(1024)], ["empty state", ""], ["omitted state", undefined]]) {
    assertLocalResponse(await getAuthorization(base, withParam(flow.params, "state", value)), 200, label);
  }
  for (const [key, label, value] of [
    ["client_id", "unknown client", "unknown"], ["client_id", "missing client", undefined],
    ["client_id", "other client owns a different redirect", otherClient.client_id],
    ["redirect_uri", "limited to its registered URI", redirect],
    ["redirect_uri", "missing redirect", undefined],
    ["redirect_uri", "double encoding", encodeURIComponent(antigravityRedirect)],
    ["response_type", "wrong response type", "token"], ["response_type", "missing response type", undefined],
    ["scope", "empty scope", ""], ["scope", "other scope", "admin"],
    ["code_challenge_method", "missing PKCE method", undefined], ["code_challenge_method", "plain PKCE", "plain"],
    ["code_challenge", "missing challenge", undefined], ["code_challenge", "short challenge", "A".repeat(42)],
    ["code_challenge", "long challenge", "A".repeat(44)], ["code_challenge", "invalid challenge", "A".repeat(42) + "+"],
    ["state", "long state", "x".repeat(1025)],
  ]) {
    assertLocalResponse(await getAuthorization(base, withParam(flow.params, key, value)), 400, label);
  }
  for (const [index, resources] of invalidResources(base).entries()) {
    assertLocalResponse(await getAuthorization(base, withResources(flow.params, resources)), 400, `resource case ${index + 1}`);
  }
});

test("R4: OAuth rejects foreign origins and incorrect body types", async t => {
  const { base } = await startOAuthRelay(t);
  const flow = await authorizationFlow(base, { redirect: antigravityRedirect });
  for (const Origin of ["https://example.com", "https://antigravity.google"]) {
    assertLocalResponse(await getAuthorization(base, flow.params, { Origin }), 403, "authorization GET origin");
    assertLocalResponse(await postAuthorization(base, {}, { Origin }), 403, "authorization POST origin");
    assertLocalResponse(await registerOAuth(base, antigravityRegistration, { Origin }), 403, "registration origin");
    assertLocalResponse(await postToken(base, new URLSearchParams(), { Origin }), 403, "token origin");
  }
  assertLocalResponse(await registerOAuth(base, antigravityRegistration, { "Content-Type": "text/plain" }), 415, "registration type");
  const json = { "Content-Type": "application/json" };
  assertLocalResponse(await postAuthorization(base, {}, json), 415, "authorization type");
  assertLocalResponse(await postToken(base, "{}", json), 415, "token type");
});

function assertPagePolicy(response, status, ...sources) {
  assertLocalResponse(response, status, "authorization page");
  assert.equal(response.headers.get("referrer-policy"), "same-origin");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const directives = response.headers.get("content-security-policy").split(";").map(directive => directive.trim());
  const actions = directives.filter(directive => directive.split(" ")[0] === "form-action");
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].split(" "), ["form-action", "'self'", ...sources]);
  assert.deepEqual(directives.filter(directive => directive !== actions[0]), [
    "default-src 'none'", "style-src 'unsafe-inline'", "frame-ancestors 'none'", "base-uri 'none'",
  ]);
}

test("R5: CSP uses only the selected transaction target on its confirmation page", async t => {
  const { base } = await startOAuthRelay(t);
  const studio = await openStudio(base, 'Project <roof> & "test"');
  const ipv4 = "http://127.0.0.1:9998/callback?next=https%3A%2F%2Fexample.com";
  const ipv6 = "http://[::1]:9997/callback";
  const client = await registerClient(base, { redirect_uris: [ipv4, antigravityRedirect, redirect, ipv6], client_name: "<img src='bad'>" });
  const targets = [
    [antigravityRedirect, ["https://antigravity.google"]], [ipv4, ["http://127.0.0.1:9998"]],
    [redirect, ["http://localhost:9999"]], [ipv6, []],
  ];
  const flows = await Promise.all(targets.map(async ([selected]) =>
    openAuthorization(base, await authorizationFlow(base, { client, redirect: selected }))));
  for (const [index, flow] of flows.entries()) {
    assertPagePolicy(flow.initial, 200);
    const retry = await flow.approve({ pairing: "wrong" });
    assertPagePolicy(retry, 400);
    assert.match(await retry.text(), /配对码无效/);
    const preview = await flow.approve({ pairing: studio.code });
    assertPagePolicy(preview, 200, ...targets[index][1]);
    const html = await preview.text();
    assert.ok(html.includes("&lt;img src=&#39;bad&#39;&gt;") && !html.includes("<img"), "client name is escaped");
    assert.ok(html.includes("Project &lt;roof&gt; &amp; &quot;test&quot;"), "project title is escaped");
    assert.equal(html.includes("授权结果将返回 antigravity.google。请只在你刚发起的客户端中完成授权。"), index === 0);
  }
  assertCallback(base, flows[3], await flows[3].approve({ confirm: "no" }));
  assertPagePolicy(await postAuthorization(base, { txn: "invalid" }), 400);
  const limited = await openAuthorization(base, await authorizationFlow(base, { client, redirect: antigravityRedirect }));
  for (let attempt = 0; attempt < 5; attempt++) assertPagePolicy(await limited.approve({ pairing: "wrong" }), 400);
  assertPagePolicy(await limited.approve({ pairing: "wrong" }), 429);
});

test("R6: cancel preserves the pairing and approval consumes it without accepting callback overrides", async t => {
  const { base } = await startOAuthRelay(t);
  const studio = await openStudio(base, "Antigravity approval");
  const client = await registerClient(base, { redirect_uris: [redirect, antigravityRedirect] });
  const options = { client, redirect: antigravityRedirect, state: "a+b & c=d % # 中文" };
  const injection = { redirect_uri: redirect, client_id: "impostor", state: "forged" };
  const cancelled = await authorize(base, studio.code, options);
  assert.equal(cancelled.preview.status, 200);
  const denied = assertCallback(base, cancelled, await cancelled.approve({ confirm: "no", ...injection }));
  assert.deepEqual([...denied.searchParams.keys()].sort(), ["error", "iss", "state"]);
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.deepEqual(await (await studio.post("poll")).json(), { status: "waiting" });
  assertPagePolicy(await cancelled.approve({ confirm: "no" }), 400);

  const approved = await authorize(base, studio.code, options);
  assert.equal(approved.preview.status, 200);
  const { callback } = await tokenRequest(base, approved, injection);
  assert.deepEqual([...callback.searchParams.keys()].sort(), ["code", "iss", "state"]);
  assertPagePolicy(await approved.approve({ confirm: "yes" }), 400);
  assertPagePolicy((await authorize(base, studio.code, options)).preview, 400);
});

test("R6: omitted and empty state stay absent while the loopback query survives", async t => {
  const { base } = await startOAuthRelay(t);
  const studio = await openStudio(base, "Query callback");
  const selected = redirect + "?original=a%2Bb&original=%E4%B8%AD";
  const client = await registerClient(base, { redirect_uris: [selected] });
  for (const state of ["", null]) {
    const flow = await authorize(base, studio.code, { client, redirect: selected, state });
    assert.equal(flow.preview.status, 200);
    const callback = assertCallback(base, flow, await flow.approve({ confirm: "no" }));
    assert.deepEqual([...callback.searchParams.keys()], ["original", "original", "iss", "error"]);
  }
  const approved = await authorize(base, studio.code, { client, redirect: selected, state: null });
  assert.equal(approved.preview.status, 200);
  const { callback } = await tokenRequest(base, approved);
  assert.deepEqual([...callback.searchParams.keys()], ["original", "original", "iss", "code"]);
});

test("R7: the Antigravity code binds its client, selected URI, verifier and resource through redemption", async t => {
  const { base } = await startOAuthRelay(t);
  const studio = await openStudio(base, "Bound callback");
  const client = await registerClient(base, { redirect_uris: [redirect, antigravityRedirect] });
  const other = await registerClient(base, antigravityRegistration);
  const flow = await authorize(base, studio.code, { client, redirect: antigravityRedirect });
  const { params, request } = await tokenRequest(base, flow);
  for (const [key, label, value] of [
    ["client_id", "wrong client", other.client_id], ["redirect_uri", "other URI for same client", redirect],
    ["code_verifier", "wrong verifier", randomBytes(32).toString("base64url")], ["code_verifier", "missing verifier", undefined],
    ["code_verifier", "short verifier", "A".repeat(42)], ["code_verifier", "long verifier", "A".repeat(129)],
    ["code_verifier", "invalid verifier", "A".repeat(42) + "+"],
  ]) {
    await assertOAuthError(await request(withParam(params, key, value)), 400, "invalid_grant", label);
  }
  for (const [index, resources] of invalidResources(base).entries()) {
    await assertOAuthError(await request(withResources(params, resources)), 400, "invalid_grant", `resource case ${index + 1}`);
  }
  await assertOAuthError(await request(withParam(params, "grant_type", "refresh_token")), 400, "unsupported_grant_type", "wrong grant");
  const valid = await request();
  assert.equal(valid.status, 200);
  const token = await valid.json();
  assert.ok(typeof token.access_token === "string" && token.access_token.length > 0, "nonempty access token");
  assert.equal(token.token_type, "Bearer");
  assert.equal(token.scope, "studio");
  assert.equal(token.expires_in, 14_400);
  assert.equal(Object.hasOwn(token, "refresh_token"), false);
  await assertOAuthError(await request(), 400, "invalid_grant", "replayed code");
});

test("R7: an Antigravity code fails after window closure or at the 60-second deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { base } = await startOAuthRelay(t);
  const client = await registerClient(base, antigravityRegistration);
  const options = { client, redirect: antigravityRedirect };
  const closed = await openStudio(base, "Closed Antigravity window");
  const { request: exchangeClosed } = await tokenRequest(base, await authorize(base, closed.code, options));
  assert.equal((await closed.post("close")).status, 204);
  await assertOAuthError(await exchangeClosed(), 400, "invalid_grant", "closed window");

  const live = await openStudio(base, "Live Antigravity window");
  const { request: exchangeExpired } = await tokenRequest(base, await authorize(base, live.code, options));
  t.mock.timers.tick(31_000);
  const poll = await live.post("poll");
  assert.equal(poll.status, 200);
  assert.equal(Number(poll.headers.get("x-voxel-lease-until")), Date.now() + 35_000);
  t.mock.timers.tick(29_000);
  await assertOAuthError(await exchangeExpired(), 400, "invalid_grant", "code deadline with live window");
});

test("R8: an Antigravity OAuth grant reads the selected Studio through modern MCP", { timeout: 5_000 }, async t => {
  const { base } = await startOAuthRelay(t);
  const selected = await openStudio(base, "Selected Antigravity project");
  const other = await openStudio(base, "Another project");
  const authorization = await exchange(base, await authorize(base, selected.code, { redirect: antigravityRedirect }));
  assert.equal((await (await selected.post("poll")).json()).status, "connected");
  assert.equal((await (await other.post("poll")).json()).status, "waiting");
  const discovery = await mcp(base, authorization, "server/discover", {}, modern);
  assert.equal(discovery.status, 200);
  assert.deepEqual((await discovery.json()).result.supportedVersions, [modern]);
  const listing = await mcp(base, authorization, "tools/list", {}, modern);
  assert.equal(listing.status, 200);
  assert.ok((await listing.json()).result.tools.some(tool => tool.name === "scene_state"));
  const scene = { name: "Selected Antigravity project", bounds: { x: 4, y: 8, z: 16 }, blockCount: 23 };
  const [reply, call] = await Promise.all([
    mcp(base, authorization, "tools/call", { name: "scene_state", arguments: {} }, modern), dispatch(selected, scene),
  ]);
  assert.equal(reply.status, 200);
  assert.equal(call.name, "scene_state");
  assert.deepEqual(call.args, {});
  const { result } = await reply.json();
  assert.deepEqual(result.structuredContent, scene);
  assert.equal(result.resultType, "complete");
});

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
  const { base } = await startOAuthRelay(t);
  assert.deepEqual(await (await fetch(base + "/health")).json(), { ok: true, service: "voxel-studio-relay", protocol: 2, mode: "oauth", surface: "web", accepting: true });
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
  const foreignRedirect = await registerOAuth(base, { redirect_uris: ["https://example.com/callback"] });
  assert.equal(foreignRedirect.status, 400);

  const studioA = await openStudio(base, "Cabin <A>");
  assert.deepEqual(Object.keys(studioA).sort(), ["code", "expiresAt", "lease", "mode", "post"]);
  const flowA = await authorize(base, studioA.code);
  const consent = await flowA.preview.text();
  assert.match(consent, /Cabin &lt;A&gt;/);
  assert.match(consent, /建筑工作流.*候选截图.*人工断点仍由你批准/);
  for (const resources of invalidResources(base)) {
    const response = await getAuthorization(base, withResources(flowA.params, resources));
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
  const replacement = await startOAuthRelay(t);
  assert.equal((await mcp(replacement.base, authorization, "tools/list")).status, 401);
});

test("codes are rejected after expiry or closure of the paired window", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { base } = await startOAuthRelay(t);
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

test("a paired Web Studio can resume with its original lease", { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base, server } = await startOAuthRelay(t);
    const origin = base;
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
    assert.equal((await studio.post("poll", {}, { Origin: "http://localhost:4175" })).status, 403);
    assert.equal((await studioRequest(base, origin).post("poll", {}, { Authorization: grant })).status, 410);
    assert.equal((await studio.post("result", { id: randomUUID(), result: scene })).status, 410);
    assert.equal((await authorize(base, studio.code)).preview.status, 400);
    assert.equal((await callTool(base, grant, "scene_state")).error.code, "studio_unavailable");

    t.mock.timers.tick(321_000);
    assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", expiresAt: expiry });
    const [read, delivered] = await Promise.all([callTool(base, grant, "scene_state"), dispatch(studio, scene)]);
    assert.deepEqual(read, scene);
    assert.equal(delivered.name, "scene_state");

    t.mock.timers.setTime(expiry - 1);
    assert.equal((await studio.post("poll")).status, 200);
    t.mock.timers.tick(1);
    assert.equal((await studio.post("poll")).status, 410);
    await assertInvalidToken(await mcp(base, grant, "ping"));
});

test("unpaired windows need both a fresh heartbeat and an unexpired pairing code", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: testEpoch });
  const { base, server } = await startOAuthRelay(t);
  const confirmation = await openStudio(base, "Waiting for confirmation");
  const approved = await openStudio(base, "Waiting for token exchange");
  const confirmationFlow = await authorize(base, confirmation.code);
  const { request } = await tokenRequest(base, await authorize(base, approved.code));
  for (let i = 2; i < 64; i++) await openStudio(base, `Waiting window ${i}`);
  assert.equal((await connectStudio(studioRequest(base, base), "Overflow")).status, 429);

  t.mock.timers.tick(35_000);
  assert.equal((await confirmationFlow.approve({ confirm: "yes" })).status, 400);
  assert.equal((await request()).status, 400);
  assert.equal((await confirmation.post("poll")).status, 410);
  assert.equal((await approved.post("poll")).status, 410);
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
  const { base, server } = await startOAuthRelay(t);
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

for (const mode of ["local", "oauth"]) {
  test(`redelivery cannot extend a long call beyond its original request timeout (${mode})`, { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base, server } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Long export", mode);
    const grant = studio.authorization;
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
}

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

for (const mode of ["local", "oauth"]) {
  test(`render finish deadlines survive heartbeat renewal and redelivery (${mode})`, { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base, server } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Render deadlines", mode);
    const call = (name, args) => callTool(base, studio.authorization, name, args);
    const first = await deliverRender(server, studio, call, { source: "scene", revision: 0 });
    assert.equal(first.delivery.startBy, testEpoch + 35_000);
    assert.equal(first.delivery.finishBy, testEpoch + 120_000);
    for (const elapsed of [30_000, 60_000, 90_000, 119_999]) {
      t.mock.timers.setTime(testEpoch + elapsed);
      const heartbeat = await studio.post("poll");
      assert.equal(heartbeat.headers.get("X-Voxel-Lease-Until"), String(testEpoch + elapsed + 35_000));
      assert.equal(heartbeat.headers.get("Access-Control-Expose-Headers"), "X-Voxel-Lease-Until");
      assert.deepEqual(await heartbeat.json(), first.delivery);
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
}

test("render download receipts retain compact metadata and replay offline", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startOAuthRelay(t);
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

  const other = await openTestWindow(base, "Other Studio", "oauth");
  const next = await deliverRender(server, other, (name, args) => callTool(base, other.authorization, name, args),
    { source: "viewport", revision: 1 });
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await other.post("result", { id: next.delivery.call.id, result: rendered(1) })).status, 204);
  assert.equal((await next.pending).revision, 1);
});

test("render calls settle on lease loss, a project switch, or closure of their pairing only", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startOAuthRelay(t);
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
  const switchResult = { switched: true, projectId: "next", name: "Next project" };
  await Promise.all([call("domain_call", select), dispatch(studio, switchResult)]);
  assert.equal((await switched.pending).error.code, "result_unknown");
  assert.equal((await studio.post("result", { id: switched.delivery.call.id, result: rendered(0) })).status, 204);

  const second = await openTestWindow(base, "Other window", "oauth");
  const secondCall = (name, args) => callTool(base, second.authorization, name, args);
  const stillOpen = await deliverRender(server, second, secondCall, args);
  const closing = await deliverRender(server, studio, call, args);
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await closing.pending).error.code, "window_closed");
  assert.equal((await second.post("result", { id: stillOpen.delivery.call.id, result: rendered(0) })).status, 204);
  assert.equal((await stillOpen.pending).revision, 0);
});

for (const mode of ["local", "oauth"]) {
  test(`a call that expires in the queue has no poll delivery (${mode})`, { timeout: 5_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base, server } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Fresh Studio", mode);
    const grant = studio.authorization;
    const bodyRead = nextRequestBody(server);
    const pending = callTool(base, grant, "edit_commit", { opId: "expired", previewId: "stale-preview" });
    await bodyRead;
    t.mock.timers.tick(25_000);
    assert.deepEqual(await (await studio.post("poll")).json(), { status: "connected", ...(mode === "oauth" && { expiresAt: testEpoch + fourHours }) });
    assert.equal((await pending).error.code, "studio_timeout");
  });
}

test("MCP discovery and window-scoped receipt replay work across both wire versions", async t => {
  const { base } = await startOAuthRelay(t);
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
  const { base } = await startOAuthRelay(t);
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
    dispatch(studio, { switched: true, projectId: "after", name: "After", receipt: receipt(switchArgs.opId) }),
  ]);
  assert.equal(switched.result.structuredContent.switched, true);
  assert.equal((await studio.post("result", { id: delivered.id, result: { receipt: receipt(late.opId) } })).status, 204);
  assert.equal((await pending).result.structuredContent.error.code, "result_unknown");
  assert.equal((await studio.post("close")).status, 204);
  for (const opId of [original.opId, late.opId]) {
    const result = await call("edit_receipt", { opId });
    assert.equal(result.result.structuredContent.error.code, "window_closed");
  }
  assert.deepEqual((await call("edit_receipt", { opId: switchArgs.opId })).result.structuredContent, receipt(switchArgs.opId));
});

for (const mode of ["local", "oauth"]) {
  test(`inspection arguments are strict and valid calls reach the paired Studio (${mode})`, async (t) => {
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Inspection", mode);
    const authorization = studio.authorization;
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
}

test("idle exit starts its countdown when the local lease closes", async t => {
  const relay = await startRelay(t, { idleExitMs: 125 });
  const studio = await openLocal(relay.base, "Cabin A");
  await delay(275);
  assert.equal((await fetch(relay.base + "/health")).status, 200);
  const closed = once(relay.server, "close");
  assert.equal((await studio.post("close")).status, 204);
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

test("--parent-stdin keeps an idle relay listening until EOF even with an expired local lease", { timeout: 5_000 }, async t => {
  const cli = await startRelayCli(t, "--parent-stdin", "--idle-exit");
  const studio = await openLocal(cli.base, "Offline desktop");
  cli.child.stdin.write("ignored\n");
  await cli.advance(356_000);
  assert.equal((await fetch(cli.base + "/health")).status, 200);
  assert.equal((await studio.post("poll")).status, 410);
  assert.equal((await callTool(cli.base, undefined, "scene_state")).error.code, "studio_unavailable");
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

function rawRequest(base, method, target, headers) {
  const socket = createConnection(Number(new URL(base).port), "127.0.0.1");
  return new Promise((resolve, reject) => {
    let response = "";
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => socket.write([method + " " + target + " HTTP/1.1", "Connection: close", ...headers, "", ""].join("\r\n")));
    socket.on("data", chunk => { response += chunk; });
    socket.once("end", () => resolve({ status: Number(response.slice(9, 12)), response }));
  });
}

test("standalone rejects ambiguous Host, Origin and request-target fields before dispatch", async t => {
  const { base, server } = await startRelay(t);
  const { port, address } = server.address();
  assert.equal(address, "127.0.0.1");
  const host = "Host: 127.0.0.1:" + port;
  const local = "Host: LOCALHOST:" + port;
  for (const headers of [[], [host, host], [host, local], ...[
    "127.0.0.1", "localhost", "127.0.0.1:0" + port, "localhost.:" + port, "127.1:" + port, "[::1]:" + port,
    "0.0.0.0:" + port, "sub.localhost:" + port, "127.0.0.1:65535", "127.0.0.1:" + port + ",localhost:" + port,
  ].map(value => ["Host: " + value])]) {
    assert.ok([400, 403].includes((await rawRequest(base, "GET", "/health", headers)).status));
  }
  for (const target of [base + "/health", "//localhost:" + port + "/health", "/\\localhost/health"]) {
    assert.ok([400, 403].includes((await rawRequest(base, "GET", target, [host])).status));
  }
  for (const method of ["GET", "POST", "OPTIONS"]) for (const origins of [
    ["Origin:"], ["Origin: null"], ["Origin: " + base], ["Origin: " + allowedOrigin, "Origin: " + allowedOrigin],
  ]) {
    const denied = await rawRequest(base, method, "/mcp", [host, ...origins]);
    assert.equal(denied.status, 403);
    assert.doesNotMatch(denied.response, /access-control-allow-origin/i);
  }
  assert.equal((await rawRequest(base, "GET", "/mcp", [host])).status, 405);
  assert.equal((await rawRequest(base, "GET", "/health", [local, "X-Forwarded-Host: public.example"])).status, 200);
  for (const origin of [allowedOrigin, "http://localhost:4175", "http://127.0.0.1:5173", "http://localhost:5173",
    "tauri://localhost", "https://tauri.localhost"]) {
    const preflight = await rawRequest(base, "OPTIONS", "/studio/poll", [local, "Origin: " + origin]);
    assert.equal(preflight.status, 204);
    assert.ok(preflight.response.includes("Access-Control-Allow-Origin: " + origin));
    assert.match(preflight.response, /Access-Control-Allow-Private-Network: true/i);
    assert.equal((await rawRequest(base, "OPTIONS", "/health", [local, "Origin: " + origin])).status, 204);
  }
  for (const origin of [[], ["Origin:"], ["Origin: null"], ["Origin: http://localhost:9000"],
    ["Origin: " + allowedOrigin, "Origin: " + allowedOrigin]]) {
    for (const method of ["POST", "OPTIONS"]) {
      const response = await rawRequest(base, method, "/studio/connect", [local, ...origin]);
      assert.equal(response.status, 403);
      assert.doesNotMatch(response.response, /access-control-allow-origin/i);
    }
  }
});

test("local MCP ignores Authorization and answers static methods without an active project", async t => {
  const { base } = await startRelay(t);
  const stale = "Bearer legacy-placeholder";
  for (const method of ["initialize", "ping", "tools/list", "server/discover"]) {
    const version = method === "server/discover" ? modern : "2025-11-25";
    const plain = await mcp(base, undefined, method, {}, version);
    const legacy = await mcp(base, stale, method, {}, version);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.has("www-authenticate"), false);
    assert.equal(await legacy.text(), await plain.text());
  }
  assert.equal((await jsonPost(base, "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.ok(Array.isArray((await callTool(base, stale, "domain_describe")).items));
  for (const [name, arguments_] of [["scene_state", {}], ["edit_receipt", { opId: "unused" }]]) {
    const reply = await mcp(base, stale, "tools/call", { name, arguments: arguments_ });
    const { result } = await reply.json();
    assert.equal(reply.status, 200);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, "studio_unavailable");
  }
  for (const path of ["/register", "/authorize", "/token", "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration",
    "/mcp/workflow", "/mcp?", "/mcp?workflow=1", "/%6dcp"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(base + path, { method, redirect: "manual", headers: { Authorization: stale } });
      assert.equal(response.status, 404);
      assert.equal(response.headers.has("location"), false);
      assert.equal(response.headers.has("www-authenticate"), false);
    }
  }
});

test("registration checks version and mode, and atomically rejects duplicate leases and competing projects", async t => {
  const { base } = await startRelay(t);
  const studio = studioRequest(base, allowedOrigin);
  for (const fields of [{ protocol: 1 }, { expectedMode: "oauth" }, { authMode: "direct" },
    { sessionId: "" }, { projectId: "" }, { projectTitle: "x".repeat(257) }]) {
    const response = await connectStudio(studio, "Invalid", { expectedMode: "local", ...fields });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_window" });
  }
  const contenders = await Promise.all([0, 1].map(() => connectStudio(studio, "First", { expectedMode: "local" })));
  assert.deepEqual(contenders.map(response => response.status).sort(), [201, 409]);
  assert.deepEqual(await contenders.find(response => response.status === 409).json(), { error: "window_exists" });
  const other = studioRequest(base, "tauri://localhost");
  const conflict = await connectStudio(other, "Other", { expectedMode: "local" });
  assert.equal(conflict.status, 409);
  const payload = await conflict.json();
  assert.deepEqual(Object.keys(payload).sort(), ["error", "occupancyId", "retryAfterMs"]);
  assert.equal(payload.error, "active_window_exists");
  assert.ok(payload.retryAfterMs >= 0 && payload.retryAfterMs <= 35_000);
  for (const path of ["poll", "close", "result"]) assert.equal((await other.post(path)).status, 410);
  assert.equal((await studioRequest(base, "tauri://localhost", studio.lease).post("close")).status, 410);
});

for (const transition of ["natural expiry", "renewal then expiry", "explicit close", "replacement"]) {
  test("local occupancy recheck after " + transition, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base } = await startRelay(t);
    const first = await openLocal(base, "First");
    const contender = studioRequest(base, allowedOrigin);
    const register = recheckOccupancyId => connectStudio(contender, "Second", { expectedMode: "local", recheckOccupancyId });
    const conflict = await register();
    assert.equal(conflict.status, 409);
    const { occupancyId, retryAfterMs } = await conflict.json();
    assert.equal(retryAfterMs, 35_000);
    if (transition === "renewal then expiry") {
      t.mock.timers.tick(1_000);
      const poll = await first.post("poll");
      assert.equal(poll.headers.get("X-Voxel-Lease-Until"), String(testEpoch + 36_000));
    }
    if (transition === "explicit close") assert.equal((await first.post("close")).status, 204);
    t.mock.timers.setTime(testEpoch + 37_000);
    if (transition === "replacement") await openLocal(base, "New owner");
    const recheck = await register(occupancyId);
    assert.equal(recheck.status, transition === "natural expiry" ? 201 : 409);
    if (transition === "explicit close" || transition === "renewal then expiry") {
      assert.equal((await register()).status, 201);
    }
    if (transition === "natural expiry") {
      assert.equal((await first.post("close")).status, 410);
      const again = studioRequest(base, allowedOrigin);
      assert.equal((await contender.post("close")).status, 204);
      assert.equal((await connectStudio(again, "Late contender", { expectedMode: "local", recheckOccupancyId: occupancyId })).status, 409);
    }
  });
}

test("local heartbeat keeps the same project writable beyond four hours", { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openLocal(base, "Persistent");
  const headers = { Authorization: "Bearer stale-placeholder" };
  for (let elapsed = 30_000; elapsed <= fourHours + 30_000; elapsed += 30_000) {
    t.mock.timers.setTime(testEpoch + elapsed);
    const bodyRead = nextRequestBody(server);
    const read = mcp(base, undefined, "tools/call", { name: "scene_state" });
    await bodyRead;
    const poll = await studio.post("poll", {}, headers);
    assert.equal(poll.headers.get("x-voxel-lease-until"), String(testEpoch + elapsed + 35_000));
    const { call } = await poll.json();
    assert.equal(call.name, "scene_state");
    assert.equal((await studio.post("result", { id: call.id, result: { ready: true } })).status, 204);
    assert.deepEqual((await (await read).json()).result.structuredContent, { ready: true });
  }
  const result = { receipt: { opId: "after-four-hours", status: "committed" } };
  const [reply] = await Promise.all([
    callTool(base, headers.Authorization, "edit_commit", { opId: result.receipt.opId, previewId: "preview" }),
    dispatch(studio, result),
  ]);
  assert.deepEqual(reply, result);
  assert.equal((await studio.post("close")).status, 204);
  assert.equal((await callTool(base, undefined, "edit_receipt", { opId: result.receipt.opId })).error.code, "studio_unavailable");
});

test("slow local requests cannot adopt a new window and static calls remain usable", async t => {
  const { base, server } = await startRelay(t);
  const empty = await holdMcpBody(server, base);
  const first = await openLocal(base, "First");
  assert.equal((await empty("tools/call", { name: "scene_state" })).body.result.structuredContent.error.code, "studio_unavailable");
  const slow = await holdMcpBody(server, base);
  const tools = await holdMcpBody(server, base);
  assert.equal((await first.post("close")).status, 204);
  const next = await openLocal(base, "Second");
  assert.equal((await slow("tools/call", { name: "scene_state" })).body.result.structuredContent.error.code, "studio_unavailable");
  assert.equal((await tools("tools/list")).body.result.tools.length, 13);
  assert.deepEqual(await (await next.post("poll")).json(), { status: "connected" });
});

test("OAuth checks grant expiry again on successful and malformed body reads", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
  const { base, server } = await startOAuthRelay(t);
  const studio = await openTestWindow(base, "Delayed body", "oauth");
  const wellformed = await holdMcpBody(server, base, studio.authorization);
  const malformed = await holdMcpBody(server, base, studio.authorization);
  t.mock.timers.tick(fourHours);
  for (const reply of [await wellformed("ping"), await malformed(undefined, undefined, "{")]) {
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.body, { error: "invalid_token" });
  }
});

for (const mode of ["local", "oauth"]) {
  test("MCP validates legacy versions, JSON envelopes and modern headers in " + mode + " mode", async t => {
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const { authorization } = await openTestWindow(base, "Wire validation", mode);
    for (const protocolVersion of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const response = await mcp(base, authorization, "initialize", { protocolVersion }, protocolVersion);
      assert.equal((await response.json()).result.protocolVersion, protocolVersion);
    }
    const headers = { ...(authorization && { Authorization: authorization }), "Content-Type": "application/json" };
    const malformed = await fetch(base + "/mcp", { method: "POST", headers, body: "{" });
    assert.equal((await malformed.json()).error.code, -32700);
    const envelope = { jsonrpc: "2.0", id: 1, method: "ping" };
    for (const params of [null, [], false, 0, "params"]) {
      const response = await jsonPost(base, "/mcp", { ...envelope, params }, headers);
      assert.equal((await response.json()).error.code, -32600);
    }
    const unsupported = await mcp(base, authorization, "ping", {}, "2026-12-14");
    assert.equal((await unsupported.json()).error.code, -32022);
    const params = { name: "scene_state", _meta: { "io.modelcontextprotocol/protocolVersion": modern } };
    for (const [name, method] of [["scene_state", "ping"], ["scene_context", "tools/call"]]) {
      const response = await jsonPost(base, "/mcp", { ...envelope, method: "tools/call", params }, {
        ...headers, "MCP-Protocol-Version": modern, "MCP-Method": method, "MCP-Name": name,
      });
      assert.equal((await response.json()).error.code, -32020);
    }
    const unknown = await mcp(base, authorization, "unsupported");
    assert.equal((await unknown.json()).error.code, -32601);
  });
}

const guards = { projectId: "first", revision: 0, contextRevision: 0 };
const switchArgs = (action, args) => ({ domain: "project", action, args: { opId: action, guards, ...args } });

test("local project switches are exclusive and publish the binding Studio actually returns", async t => {
  const { base, server } = await startRelay(t);
  const studio = await openLocal(base, "First", allowedOrigin, { projectId: "first" });
  const ready = nextRequestBody(server);
  const read = callTool(base, undefined, "scene_state");
  await ready;
  const { call: delivery } = await (await studio.post("poll")).json();
  const action = (name, args) => callTool(base, undefined, "domain_call", switchArgs(name, args));
  assert.equal((await action("select", { id: "requested" })).error.code, "studio_busy");
  assert.equal((await studio.post("result", { id: delivery.id, result: { projectId: "first" } })).status, 204);
  assert.deepEqual(await read, { projectId: "first" });

  for (const [name, args] of [["create", { name: "Created" }], ["select", { id: "requested" }], ["delete", { id: "removed", name: "Removed" }]]) {
    const held = await holdMcpBody(server, base);
    const ready = nextRequestBody(server);
    const switching = action(name, args);
    await ready;
    const result = { switched: true, projectId: "actual-" + name, name };
    const { call } = await (await studio.post("poll")).json();
    assert.equal((await callTool(base, undefined, "scene_state")).error.code, "studio_busy");
    assert.equal((await studio.post("result", { id: call.id, result })).status, 204);
    assert.deepEqual(await switching, result);
    const stale = await held("tools/call", { name: "scene_state" });
    assert.equal(stale.body.result.structuredContent.error.code, "studio_unavailable");
    assert.equal((await studio.post("poll", { projectId: "first", projectTitle: "Wrong project" })).status, 400);
    const reading = nextRequestBody(server);
    const following = callTool(base, undefined, "scene_state");
    await reading;
    const renamed = await studio.post("poll", { projectId: result.projectId, projectTitle: "Renamed" });
    const next = (await renamed.json()).call;
    assert.equal(next.name, "scene_state");
    assert.equal((await studio.post("result", { id: next.id, result: { projectId: result.projectId } })).status, 204);
    assert.deepEqual(await following, { projectId: result.projectId });
  }
});

test("cancelling project.delete leaves the original lease and generation available", async t => {
  const { base, server } = await startRelay(t);
  const studio = await openLocal(base, "First", allowedOrigin, { projectId: "first" });
  const held = await holdMcpBody(server, base);
  const readDelete = nextRequestBody(server);
  const deletion = callTool(base, undefined, "domain_call", switchArgs("delete", { id: "first", name: "First" }));
  await readDelete;
  const { call } = await (await studio.post("poll")).json();
  assert.equal(call.args.action, "delete");
  assert.equal((await callTool(base, undefined, "scene_state")).error.code, "studio_busy");

  const cancelled = { deleted: false, projectId: "first" };
  const confirmation = await studio.post("result", { id: call.id, result: cancelled });
  assert.equal(confirmation.status, 204);
  assert.deepEqual(await deletion, cancelled);

  // This MCP request captured the original lease and project generation before the cancellation.
  const following = held("tools/call", { name: "scene_state" });
  const poll = await studio.post("poll", { projectId: "first", projectTitle: "First" });
  assert.equal(poll.status, 200);
  const { call: next } = await poll.json();
  assert.equal(next.name, "scene_state");
  const live = { projectId: "first", name: "First" };
  assert.equal((await studio.post("result", { id: next.id, result: live })).status, 204);
  assert.deepEqual((await following).body.result.structuredContent, live);
});

for (const cancellation of [
  { deleted: false, projectId: "wrong" },
  { deleted: false, projectId: "wrong", switched: false },
  { deleted: false, projectId: "first", switched: true, name: "First" },
  { deleted: false, projectId: "first", name: "Contradictory target" },
]) {
  test("an inconsistent project.delete cancellation invalidates the lease: " + JSON.stringify(cancellation), async t => {
    const { base, server } = await startRelay(t);
    const studio = await openLocal(base, "First", allowedOrigin, { projectId: "first" });
    const received = nextRequestBody(server);
    const deletion = callTool(base, undefined, "domain_call", switchArgs("delete", { id: "first", name: "First" }));
    await received;
    const { call } = await (await studio.post("poll")).json();
    assert.equal((await studio.post("result", { id: call.id, result: cancellation })).status, 410);
    assert.equal((await deletion).error.code, "result_unknown");
    assert.equal((await studio.post("poll")).status, 410);
    assert.equal((await callTool(base, undefined, "scene_state")).error.code, "studio_unavailable");
  });
}

test("a known failure releases the local switch barrier and ambiguous handoffs invalidate the lease", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: testEpoch });
  const { base, server } = await startRelay(t);
  const studio = await openLocal(base, "First");
  const select = () => callTool(base, undefined, "domain_call", switchArgs("select", { id: "other" }));
  const unchanged = { switched: false };
  assert.deepEqual((await Promise.all([select(), dispatch(studio, unchanged)]))[0], unchanged);
  let read = nextRequestBody(server);
  const queued = select();
  await read;
  t.mock.timers.tick(25_000);
  assert.equal((await queued).error.code, "studio_timeout");

  read = nextRequestBody(server);
  const delivered = select();
  await read;
  const { call } = await (await studio.post("poll")).json();
  assert.equal(call.name, "domain_call");
  t.mock.timers.tick(25_000);
  assert.equal((await studio.post("result", { id: call.id, result: { switched: true, projectId: "other", name: "Other" } })).status, 410);
  assert.equal((await delivered).error.code, "result_unknown");
  assert.equal((await studio.post("poll")).status, 410);
  const fresh = await openLocal(base, "Current");
  read = nextRequestBody(server);
  const incomplete = select();
  await read;
  const next = (await (await fresh.post("poll")).json()).call;
  assert.equal((await fresh.post("result", { id: next.id, result: { switched: true } })).status, 410);
  assert.equal((await incomplete).error.code, "result_unknown");
});

test("a cancelled local switch releases a queued call and invalidates a delivered lease", async t => {
  const { base, server } = await startRelay(t);
  const studio = await openLocal(base, "First");
  const tool = { name: "domain_call", arguments: switchArgs("select", { id: "other" }) };
  for (const delivered of [false, true]) {
    const controller = new AbortController();
    const bodyRead = nextRequestBody(server);
    const responseClosed = new Promise(resolve => server.once("request", (_req, res) => res.once("close", resolve)));
    const switching = fetch(base + "/mcp", { method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: tool }) });
    switching.catch(() => {});
    await bodyRead;
    if (delivered) assert.equal((await (await studio.post("poll")).json()).call.name, "domain_call");
    controller.abort();
    await assert.rejects(switching, { name: "AbortError" });
    await responseClosed;
    if (!delivered) {
      const value = { projectId: "first" };
      assert.deepEqual((await Promise.all([callTool(base, undefined, "scene_state"), dispatch(studio, value)]))[0], value);
    }
  }
  assert.equal((await studio.post("poll")).status, 410);
  assert.equal((await callTool(base, undefined, "scene_state")).error.code, "studio_unavailable");
});

test("parent EOF wakes active polls and bounds drain even when an HTTP body stays open", { timeout: 5_000 }, async t => {
  const parentStdin = new PassThrough();
  const { base, server } = await startRelay(t, { parentStdin });
  const studio = await openLocal(base, "Desktop");
  assert.equal((await studio.post("poll")).status, 200);
  const received = once(server, "request");
  const hold = httpRequest(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" } });
  const heldClosed = new Promise(resolve => hold.once("close", resolve));
  hold.on("error", () => {});
  hold.flushHeaders();
  await received;
  const pollBody = nextRequestBody(server);
  const poll = studio.post("poll");
  await pollBody;
  const started = performance.now();
  const closed = once(server, "close");
  parentStdin.end();
  assert.equal((await poll).status, 410);
  const health = await fetch(base + "/health");
  assert.deepEqual(await health.json(), { ok: true, service: "voxel-studio-relay", protocol: 2, mode: "local",
    surface: "standalone", accepting: false });
  assert.equal((await connectStudio(studio, "New", { expectedMode: "local" })).status, 503);
  const failed = await mcp(base, undefined, "tools/call", { name: "scene_state" });
  assert.equal(failed.status, 503);
  await Promise.all([heldClosed, closed]);
  assert.ok(performance.now() - started < 1_400);
});

test("a fresh CLI process serves the same local URL without credentials", { timeout: 5_000 }, async t => {
  const first = await startRelayCli(t, { realTime: true });
  const studio = await openLocal(first.base, "Before restart");
  const stale = studioRequest(first.base, allowedOrigin);
  const conflict = await connectStudio(stale, "Backup", { expectedMode: "local" });
  const { occupancyId } = await conflict.json();
  const read = () => callTool(first.base, undefined, "scene_state");
  const result = { projectId: "fixture" };
  assert.deepEqual((await Promise.all([read(), dispatch(studio, result)]))[0], result);
  first.child.kill();
  await first.exited;
  const port = Number(new URL(first.base).port);
  const second = await startRelayCli(t, { realTime: true, port });
  assert.notEqual(second.child.pid, first.child.pid);
  assert.equal(second.base, first.base);
  assert.equal((await studio.post("poll")).status, 410);
  assert.equal((await connectStudio(stale, "Backup", { expectedMode: "local", recheckOccupancyId: occupancyId })).status, 409);
  assert.equal((await read()).error.code, "studio_unavailable");
  const fresh = await openLocal(first.base, "After restart");
  assert.deepEqual((await Promise.all([read(), dispatch(fresh, result)]))[0], result);
  t.diagnostic(JSON.stringify({ port, oldPid: first.child.pid, newPid: second.child.pid,
    oldLease: 410, staleRecheck: 409, readBefore: 200, readAfter: 200 }));
});

test("every advertised tool has a schema-valid argument example", async () => {
  const { tools, argumentErrorDetails, validArguments } = await import("./tools.mjs");
  for (const { name } of tools) {
    const { example } = argumentErrorDetails(name, null);
    assert.ok(validArguments(name, example), name);
  }
});

for (const mode of ["local", "oauth"]) {
  test(`Relay classifies transferred and mutating variants at delivery (${mode})`, async t => {
    const { default: { calls } } = await import("../../tests/fixtures/provider-catalog.json", { with: { type: "json" } });
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const cases = calls.filter(row => row.profile === "general" && row.valid &&
      ["navigation.redstone", "project.upload_chunk", "inbox.post", "scene_custom", "navigation.play_tour"].includes(row.leaf));
    assert.equal(cases.length, 7);
    for (const row of cases) {
      const studio = await openTestWindow(base, row.name, mode);
      const token = studio.authorization;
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
}

for (const mode of ["local", "oauth"]) {
  test(`Relay binds validated mixed image content to the requested photo set (${mode})`, async t => {
    const { default: { pixelPayloads } } = await import("../../tests/fixtures/provider-catalog.json", { with: { type: "json" } });
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Reference images", mode);
    const token = studio.authorization;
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
}

for (const mode of ["local", "oauth"]) {
  test(`Relay grants a larger result budget only to its delivered file call (${mode})`, async t => {
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Export", mode);
    const token = studio.authorization;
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
}

for (const mode of ["local", "oauth"]) {
  test("candidate PNGs and download results stay bound to the request in " + mode + " mode", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: testEpoch });
    const { base } = await (mode === "local" ? startRelay(t) : startOAuthRelay(t));
    const studio = await openTestWindow(base, "Candidate downloads", mode);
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
      if (mode === "local") assert.equal(replay.error.code, "studio_unavailable");
      else if (candidateId !== "active") assert.equal(replay.error.code, "invalid_view");
      else assert.deepEqual([replay.candidateId, replay.replayed, replay.image], [candidateId, true, undefined]);
    }
  });
}
