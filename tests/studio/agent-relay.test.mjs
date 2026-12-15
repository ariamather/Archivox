import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const { outputFiles: [bundle] } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
      export { observeRelayPreference, relayPreferenceKey } from "./apps/studio/src/agent/useAgentHost.ts";
      export { mountRelayConnection, localMcpOwner } from "./apps/studio/src/agent/useRelayConnection.ts";
      export { discoverRelay, resolveAgentRelayEndpoint } from "./apps/studio/src/agentRelayEndpoint.ts";
    `,
  },
  bundle: true, format: "esm", platform: "node", write: false, target: "es2022", loader: { ".css": "empty" },
});
const temp = mkdtempSync(join(tmpdir(), "studio-agent-relay-test-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const moduleFile = join(temp, "relay.mjs");
writeFileSync(moduleFile, bundle.contents);
const { mountRelayConnection, observeRelayPreference, relayPreferenceKey, localMcpOwner, discoverRelay, resolveAgentRelayEndpoint } =
  await import(pathToFileURL(moduleFile));

const epoch = 1_800_000_000_000;
const first = { session: "session-a", projectId: "a", projectTitle: "Cabin" };
const second = { session: "session-b", projectId: "b", projectTitle: "Tower" };
const health = (mode = "local", surface = "standalone", accepting = true) =>
  Response.json({ ok: true, service: "voxel-studio-relay", protocol: 2, mode, surface, accepting });
const register = () => Response.json({ mode: "local", status: "connected", leaseUntil: Date.now() + 35_000 }, { status: 201 });
const poll = (extra = {}, leaseUntil = Date.now() + 35_000) => Response.json({ status: "connected", ...extra },
  { headers: leaseUntil === null ? {} : { "X-Voxel-Lease-Until": String(leaseUntil) } });
const reply = (status, error) => error ? Response.json({ error }, { status }) : new Response(null, { status });
const until = async predicate => {
  for (let tick = 0; tick < 100; tick++) {
    const result = predicate();
    if (result) return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Expected asynchronous connection event");
};

function browser(t, { url = "http://127.0.0.1:5173", meta = [], native, saved, readOnly = false } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: epoch });
  t.mock.method(Math, "random", () => 0);
  const requests = [];
  const sends = [];
  const views = [];
  const storage = new Map(saved === undefined ? [] : [[relayPreferenceKey, saved]]);
  const handoff = { current: null, epoch: 0 };
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", querySelectorAll: () =>
    meta.map(content => ({ getAttribute: () => content })) });
  if (native) window.__TAURI__ = { core: { invoke: native } };
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => {
    if (readOnly) throw new Error("blocked");
    storage.set(key, value);
  } };
  const globals = { window, document, localStorage, location: new URL(url), navigator: { onLine: false } };
  const original = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const mounts = new Set();
  const stopObserving = observeRelayPreference(handoff);
  t.after(() => {
    for (const mount of mounts) mount.dispose();
    stopObserving();
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  t.mock.method(globalThis, "fetch", (address, options) => {
    const path = new URL(address).pathname;
    const body = options.body && JSON.parse(options.body);
    const respond = Promise.withResolvers();
    const request = { address, path, options, body, ...respond, taken: false };
    requests.push(request);
    // A connect response can arrive after the component is gone.
    if (path !== "/studio/connect") {
      options.signal.addEventListener("abort", () => respond.reject(options.signal.reason), { once: true });
    }
    return respond.promise;
  });
  const take = path => until(() => {
    const next = requests.find(request => request.path === path && !request.taken && !request.options.signal.aborted);
    if (next) next.taken = true;
    return next;
  });
  const seen = path => requests.filter(request => request.path === path);
  function storageEvent(value) {
    const oldValue = storage.get(relayPreferenceKey) ?? null;
    storage.set(relayPreferenceKey, value);
    window.dispatchEvent(Object.assign(new Event("storage"), { key: relayPreferenceKey, oldValue, newValue: value }));
  }
  function mount(binding = first, dispatch) {
    const mounted = mountRelayConnection({ handoff, read: () => binding, forget() {},
      report: view => views.push(view),
      bind: connection => (name, args, signal, _retain, transfer) => {
        sends.push({ connection, name, args, signal });
        return dispatch ? dispatch(name, transfer, signal) : Promise.resolve({ projectId: connection.binding.projectId });
      },
    });
    mounts.add(mounted);
    return { ...mounted, dispose() { mounts.delete(mounted); mounted.dispose(); } };
  }
  return { handoff, storage, window, document, views, sends, take, seen, mount, storageEvent,
    state: () => views.at(-1)?.status.state, tick: ms => t.mock.timers.tick(ms) };
}

async function connect(env, response = health()) {
  (await env.take("/health")).resolve(response);
  const request = await env.take("/studio/connect");
  request.resolve(register());
  return request;
}

async function ready(env) {
  const request = await env.take("/studio/poll");
  request.resolve(poll());
  await until(() => env.state() === "ready");
  return request;
}

test("endpoint discovery reads current origin and meta and fails closed on v1, foreign surfaces and mixed health", async t => {
  const env = browser(t, { url: "http://localhost:4175" });
  assert.deepEqual(resolveAgentRelayEndpoint(), {
    base: "http://127.0.0.1:4189", surface: "standalone", expectedMode: "local", native: undefined,
  });
  for (const url of ["http://127.0.0.1:4194", "http://[::1]:5173", "http://localhost:4000", "https://example.test"]) {
    globalThis.location = new URL(url);
    assert.equal(resolveAgentRelayEndpoint(), undefined, url);
  }
  document.querySelectorAll = () => [{ getAttribute: () => "same-origin" }];
  const endpoint = resolveAgentRelayEndpoint();
  assert.equal(endpoint.base, "https://example.test");
  for (const invalid of [health("local", "web"), health("oauth", "standalone"), Response.json({ ok: true, service: "voxel-studio-relay" }),
    Response.json({ ok: true, service: "voxel-studio-relay", protocol: 2, mode: "oauth", surface: "web", accepting: true, extra: 1 })]) {
    const found = discoverRelay(endpoint, new AbortController().signal);
    const request = await env.take("/health");
    assert.equal(request.options.redirect, "error");
    assert.equal(request.options.cache, "no-store");
    request.resolve(invalid);
    await assert.rejects(found);
  }
  document.querySelectorAll = () => [{ getAttribute: () => "unexpected" }];
  assert.equal(resolveAgentRelayEndpoint(), undefined);
});

test("local auto-mount waits for a first valid poll, updates title and reconnects after Relay replacement", async t => {
  const env = browser(t);
  const binding = { ...first };
  env.mount(binding);
  const registration = await connect(env);
  assert.equal(registration.body.protocol, 2);
  assert.equal(registration.body.expectedMode, "local");
  assert.equal(registration.body.sessionId, first.session);
  const current = env.handoff.active;
  assert.equal(current.id, localMcpOwner);
  assert.equal(env.state(), "connecting");
  const initial = await ready(env);
  assert.deepEqual(initial.body, { lease: registration.body.lease, projectId: "a", projectTitle: "Cabin" });
  const interrupted = await env.take("/studio/poll");
  interrupted.resolve(reply(503));
  await until(() => env.state() === "retrying");
  binding.projectTitle = "Renamed";
  current.binding.projectTitle = binding.projectTitle;
  env.window.dispatchEvent(new Event("online"));
  const retry = await env.take("/studio/poll");
  assert.equal(retry.body.lease, registration.body.lease);
  assert.equal(retry.body.projectTitle, "Renamed");
  const beforeConflict = env.views.length;
  retry.resolve(reply(409, "poll_in_progress"));
  await until(() => env.views.length > beforeConflict && env.state() === "retrying");
  env.tick(1_000);
  const sameLease = await env.take("/studio/poll");
  assert.equal(sameLease.body.lease, registration.body.lease);
  sameLease.resolve(reply(410));
  const close = await env.take("/studio/close");
  assert.equal(close.body.lease, registration.body.lease);
  close.resolve(reply(410));
  env.tick(500);
  const replacement = await connect(env);
  assert.notEqual(replacement.body.lease, registration.body.lease);
  assert.equal(env.handoff.active.id, current.id);
  assert.notEqual(env.handoff.active.mountId, current.mountId);
  await ready(env);
});

test("pause during connect retires the original lease even when registration returns after close", async t => {
  let ensures = 0;
  const env = browser(t, { native: async command => { assert.equal(command, "relay_start"); ensures++; } });
  const controls = env.mount();
  (await env.take("/health")).resolve(health());
  const registration = await env.take("/studio/connect");
  controls.pause();
  assert.equal(env.state(), "paused");
  assert.equal(env.storage.get(relayPreferenceKey), "false");
  const early = await env.take("/studio/close");
  early.resolve(reply(410));
  registration.resolve(register());
  const late = await env.take("/studio/close");
  assert.deepEqual(late.body, early.body);
  assert.equal(late.body.lease, registration.body.lease);
  late.resolve(reply(204));
  env.tick(90_000);
  env.window.dispatchEvent(new Event("online"));
  assert.equal(env.seen("/studio/poll").length, 0);
  assert.equal(ensures, 1);
  controls.resume();
  await connect(env);
  await ready(env);
  assert.equal(ensures, 2);
  assert.equal(env.storage.get(relayPreferenceKey), "true");
});

test("storage pauses sibling windows and waits for explicit resume in each sibling", async t => {
  const env = browser(t);
  const controls = env.mount();
  await connect(env);
  await ready(env);
  env.storageEvent("false");
  assert.equal(env.state(), "paused");
  (await env.take("/studio/close")).resolve(reply(204));
  env.storageEvent("true");
  env.window.dispatchEvent(new Event("online"));
  env.tick(60_000);
  assert.equal(env.seen("/studio/connect").length, 1);
  controls.resume();
  await connect(env);
  await ready(env);
});

async function assertNoNewLocalWork(env) {
  env.window.dispatchEvent(new Event("online"));
  env.document.dispatchEvent(new Event("visibilitychange"));
  env.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.state(), "paused");
  assert.equal(env.seen("/studio/connect").length, 1);
  assert.equal(env.seen("/studio/poll").length, 2);
  assert.deepEqual(env.sends, []);
}

for (const siblingResumes of [false, true]) {
  test("a same-origin pause while the Agent UI is unmounted survives remount, sibling resumes: " + siblingResumes, async t => {
    let ensures = 0;
    const env = browser(t, { native: async () => { ensures++; } });
    env.mount().dispose(); // Also exercise the mount replay before the first health response.
    const drawer = env.mount();
    await connect(env);
    await ready(env);
    await env.take("/studio/poll");
    drawer.dispose();
    (await env.take("/studio/close")).resolve(reply(204));
    await env.handoff.pendingClose?.attempt;
    env.storageEvent("false");
    if (siblingResumes) env.storageEvent("true");
    const before = ensures;
    env.mount();
    await assertNoNewLocalWork(env);
    assert.equal(ensures, before);
  });
}

test("BFCache pageshow reconciles a saved pause even when no storage event was delivered", async t => {
  let ensures = 0;
  const env = browser(t, { native: async () => { ensures++; } });
  env.mount();
  await connect(env);
  await ready(env);
  await env.take("/studio/poll");
  env.window.dispatchEvent(new Event("pagehide"));
  (await env.take("/studio/close")).resolve(reply(204));
  await env.handoff.pendingClose?.attempt;
  env.storage.set(relayPreferenceKey, "false");
  env.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await assertNoNewLocalWork(env);
  assert.equal(ensures, 1);
});

test("a failed local pause write wins over a saved true through remount and BFCache return", async t => {
  let ensures = 0;
  const env = browser(t, { native: async () => { ensures++; }, saved: "true", readOnly: true });
  const drawer = env.mount();
  await connect(env);
  await ready(env);
  await env.take("/studio/poll");
  drawer.pause();
  (await env.take("/studio/close")).resolve(reply(204));
  await env.handoff.pendingClose?.attempt;
  drawer.dispose();
  env.mount();
  env.window.dispatchEvent(new Event("pagehide"));
  env.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await assertNoNewLocalWork(env);
  assert.equal(env.views.at(-1).storageFailed, true);
  assert.equal(env.storage.get(relayPreferenceKey), "true");
  assert.equal(ensures, 1);
});

test("the startup waiting for close rechecks persisted preference before native ensure", async t => {
  let ensures = 0;
  const env = browser(t, { native: async () => { ensures++; } });
  const previous = env.mount();
  await connect(env);
  await ready(env);
  await env.take("/studio/poll");
  previous.dispose();
  const close = await env.take("/studio/close");
  env.mount(second);
  env.storage.set(relayPreferenceKey, "false");
  close.resolve(reply(204));
  await env.handoff.pendingClose?.attempt;
  await assertNoNewLocalWork(env);
  assert.equal(ensures, 1);
});

test("a normal same-origin Web tab honors a pause received while its Agent UI was unmounted", async t => {
  const env = browser(t, { url: "http://127.0.0.1:5263", meta: ["same-origin"] });
  const drawer = env.mount();
  await connect(env, health("local", "web"));
  await ready(env);
  await env.take("/studio/poll");
  drawer.dispose();
  (await env.take("/studio/close")).resolve(reply(204));
  await env.handoff.pendingClose?.attempt;
  env.storageEvent("false");
  env.mount();
  await assertNoNewLocalWork(env);
  assert.equal(env.seen("/health").length, 1);
});

test("a denied preference write still pauses this window and a stored pause skips native startup", async t => {
  const env = browser(t, { native: async () => assert.fail("Paused window cannot start native Relay"), readOnly: true, saved: "false" });
  const controls = env.mount();
  assert.equal(env.state(), "paused");
  controls.pause();
  assert.equal(env.views.at(-1).storageFailed, true);
  assert.equal(env.seen("/health").length, 0);
});

test("StrictMode cleanup and BFCache restoration produce one active poll chain", async t => {
  let ensures = 0;
  const native = Promise.withResolvers();
  const env = browser(t, { native: () => { ensures++; return native.promise; } });
  env.mount().dispose();
  env.mount();
  native.resolve();
  const firstRegistration = await connect(env);
  await ready(env);
  assert.equal(ensures, 1);
  const waiting = await env.take("/studio/poll");
  env.window.dispatchEvent(new Event("pagehide"));
  assert.equal(waiting.options.signal.aborted, true);
  const close = await env.take("/studio/close");
  assert.equal(close.body.lease, firstRegistration.body.lease);
  close.resolve(reply(204));
  env.window.dispatchEvent(new Event("pageshow"));
  env.window.dispatchEvent(new Event("pageshow"));
  const restored = await connect(env);
  assert.notEqual(firstRegistration.body.lease, restored.body.lease);
  await ready(env);
  assert.equal(env.seen("/studio/connect").length, 2);
});

const occupancyId = "a5b6c7d8-0000-4000-8000-123456789012";
const occupied = () => Response.json({ error: "active_window_exists", occupancyId, retryAfterMs: 35_000 }, { status: 409 });

async function residual(env) {
  (await env.take("/health")).resolve(health());
  (await env.take("/studio/connect")).resolve(occupied());
  await until(() => env.state() === "checking-occupancy");
  env.tick(35_000);
  assert.equal(env.seen("/studio/connect").length, 1);
  env.tick(250);
  (await env.take("/health")).resolve(health());
  const check = await env.take("/studio/connect");
  assert.equal(check.body.recheckOccupancyId, occupancyId);
  return check;
}

test("a stale local occupancy gets one bounded recheck and can claim a naturally expired lease", async t => {
  const env = browser(t);
  env.mount();
  (await residual(env)).resolve(register());
  await ready(env);
});

test("a failed residual recheck becomes explicit conflict across page, focus and project changes", async t => {
  const env = browser(t);
  const controls = env.mount();
  (await residual(env)).resolve(reply(409, "active_window_exists"));
  await until(() => env.state() === "conflict");
  controls.dispose();
  const next = env.mount(second);
  env.window.dispatchEvent(new Event("online"));
  env.window.dispatchEvent(new Event("pagehide"));
  env.window.dispatchEvent(new Event("pageshow"));
  env.tick(60_000);
  assert.equal(env.state(), "conflict");
  assert.equal(env.seen("/studio/connect").length, 2);
  next.resume();
  const third = await connect(env);
  assert.equal(third.body.recheckOccupancyId, undefined);
  assert.equal(third.body.projectId, "b");
});

for (const late of ["rejected", "accepted"]) {
  test("switching projects while a residual recheck response is held blocks another registration: " + late, async t => {
    const env = browser(t);
    const drawer = env.mount();
    const recheck = await residual(env);
    const result = late === "rejected" ? reply(409, "active_window_exists") : register();
    drawer.dispose();
    const reopened = env.mount(second);
    env.window.dispatchEvent(new Event("focus"));
    env.document.dispatchEvent(new Event("visibilitychange"));
    env.window.dispatchEvent(new Event("online"));
    env.window.dispatchEvent(new Event("pagehide"));
    env.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    const early = await env.take("/studio/close");
    assert.deepEqual(early.body, { lease: recheck.body.lease });
    early.resolve(reply(410));
    // The old owner has released the window. Deliver its already-decided recheck response now.
    recheck.resolve(result);
    if (late === "accepted") {
      const cleanup = await env.take("/studio/close");
      assert.deepEqual(cleanup.body, early.body);
      cleanup.resolve(reply(204));
    }
    await env.handoff.pendingClose?.attempt;
    env.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.state(), "conflict");
    assert.equal(env.seen("/health").length, 2);
    assert.equal(env.seen("/studio/connect").length, 2);
    assert.equal(env.seen("/studio/poll").length, 0);
    reopened.resume();
    const explicit = await connect(env);
    assert.equal(explicit.body.projectId, second.projectId);
    assert.equal(explicit.body.recheckOccupancyId, undefined);
    await ready(env);
  });
}

test("an unanswered recheck remains locked after pagehide and BFCache restoration", async t => {
  const env = browser(t);
  env.mount();
  const recheck = await residual(env);
  env.window.dispatchEvent(new Event("pagehide"));
  const close = await env.take("/studio/close");
  close.resolve(reply(410));
  env.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  recheck.reject(new TypeError("connection was lost before its response"));
  (await env.take("/studio/close")).resolve(reply(410));
  await env.handoff.pendingClose?.attempt;
  env.tick(60_000);
  assert.equal(env.state(), "conflict");
  assert.equal(env.seen("/health").length, 2);
  assert.equal(env.seen("/studio/connect").length, 2);
});

test("manual project change aborts work, closes the original lease and registers from published binding", async t => {
  const env = browser(t);
  const deferred = Promise.withResolvers();
  const controls = env.mount(first, () => deferred.promise);
  const original = await connect(env);
  const delivery = await env.take("/studio/poll");
  delivery.resolve(poll({ call: { id: "read", name: "scene_state" }, startBy: Date.now() + 5_000 }));
  const working = await until(() => env.sends[0]);
  const oldPoll = await env.take("/studio/poll");
  controls.dispose();
  env.mount(second);
  assert.equal(oldPoll.options.signal.aborted, true);
  assert.equal(working.signal.aborted, true);
  const close = await env.take("/studio/close");
  assert.equal(close.body.lease, original.body.lease);
  assert.equal(env.seen("/health").length, 1);
  close.resolve(reply(204));
  deferred.resolve({ late: true });
  const next = await connect(env);
  assert.equal(next.body.projectId, second.projectId);
  assert.equal(next.body.sessionId, second.session);
  assert.notEqual(next.body.lease, original.body.lease);
  assert.equal(env.seen("/studio/result").length, 0);
});

test("controlled handoff keeps the lease only for its trigger and waits for acknowledgement to sync new metadata", async t => {
  const env = browser(t);
  const switched = Promise.withResolvers();
  const old = env.mount(first, (_name, transfer) => {
    transfer.begin();
    env.handoff.current = { target: second.projectId, connection: env.handoff.active };
    old.dispose();
    env.mount(second).dispose();
    env.mount(second);
    return switched.promise;
  });
  const initial = await connect(env);
  const original = env.handoff.active;
  const trigger = await env.take("/studio/poll");
  trigger.resolve(poll({ call: { id: "select", name: "domain_call" }, startBy: Date.now() + 5_000 }));
  const whileSwitching = await env.take("/studio/poll");
  assert.deepEqual(whileSwitching.body, { lease: initial.body.lease });
  assert.equal(env.handoff.active, original);
  assert.equal(original.binding.session, second.session);
  assert.equal(env.seen("/studio/connect").length, 1);
  const result = { switched: true, projectId: "b", name: "Tower" };
  switched.resolve(result);
  const post = await env.take("/studio/result");
  assert.deepEqual(post.body, { lease: initial.body.lease, id: "select", result });
  post.resolve(reply(204));
  await until(() => env.handoff.current === null);
  assert.equal(whileSwitching.options.signal.aborted, true);
  const next = await env.take("/studio/poll");
  assert.deepEqual(next.body, { lease: initial.body.lease, projectId: "b", projectTitle: "Tower" });
});

test("result 410 aborts the old mount and only reconstructs the connection", async t => {
  const env = browser(t);
  env.mount();
  await connect(env);
  const firstPoll = await env.take("/studio/poll");
  firstPoll.resolve(poll({ call: { id: "write", name: "edit_commit" }, startBy: Date.now() + 5_000 }));
  (await env.take("/studio/result")).resolve(reply(410));
  (await env.take("/studio/close")).resolve(reply(410));
  env.tick(500);
  await connect(env);
  await ready(env);
  assert.equal(env.sends.length, 1);
  assert.equal(env.sends[0].signal.aborted, true);
});

test("Web hosted OAuth discovers without registering and uses only manual same-origin pairing", async t => {
  const env = browser(t, { url: "http://localhost:5261", meta: ["same-origin"],
    native: () => assert.fail("Web meta must take priority over injected native bridge") });
  const controls = env.mount();
  (await env.take("/health")).resolve(health("oauth", "web"));
  await until(() => env.state() === "idle");
  env.tick(60_000);
  assert.equal(env.seen("/studio/connect").length, 0);
  controls.pair();
  (await env.take("/health")).resolve(health("oauth", "web"));
  const registration = await env.take("/studio/connect");
  assert.equal(registration.address, "http://localhost:5261/studio/connect");
  assert.equal(registration.body.expectedMode, "oauth");
  assert.notEqual(env.handoff.active.id, localMcpOwner);
  assert.equal(env.handoff.active.mountId, undefined);
  registration.resolve(Response.json({ mode: "oauth", code: "12345-ABCDE", expiresAt: Date.now() + 300_000 }, { status: 201 }));
  const waiting = await env.take("/studio/poll");
  waiting.resolve(Response.json({ status: "waiting" }, { headers: { "X-Voxel-Lease-Until": String(Date.now() + 35_000) } }));
  await until(() => env.state() === "waiting");
  controls.disconnect();
  (await env.take("/studio/close")).resolve(reply(503));
  await until(() => env.state() === "close-error");
  controls.disconnect();
  (await env.take("/studio/close")).resolve(reply(410));
  await until(() => env.state() === "idle");
  assert.equal(env.seen("/studio/connect").length, 1);
  controls.pair();
  (await env.take("/health")).resolve(health("oauth", "web"));
  assert.equal((await env.take("/studio/connect")).body.expectedMode, "oauth");
});

async function pairOAuth(t) {
  const env = browser(t, { url: "http://localhost:5261", meta: ["same-origin"] });
  const controls = env.mount();
  (await env.take("/health")).resolve(health("oauth", "web"));
  await until(() => env.state() === "idle");
  controls.pair();
  (await env.take("/health")).resolve(health("oauth", "web"));
  const registration = await env.take("/studio/connect");
  registration.resolve(Response.json({ mode: "oauth", code: "12345-ABCDE", expiresAt: Date.now() + 300_000 }, { status: 201 }));
  return { env, registration };
}

test("OAuth keeps its valid grant across a delayed poll and discards the call from its expired lease", async t => {
  const { env, registration } = await pairOAuth(t);
  const expiresAt = Date.now() + 4 * 60 * 60_000;
  (await env.take("/studio/poll")).resolve(poll({ status: "waiting" }));
  await until(() => env.state() === "waiting");

  const delayed = await env.take("/studio/poll");
  const originalLeaseUntil = Date.now() + 35_000;
  env.tick(36_000);
  const lateCall = { id: "late", name: "scene_state" };
  delayed.resolve(poll({ expiresAt, call: lateCall, startBy: originalLeaseUntil }, originalLeaseUntil));
  await until(() => env.state() === "error" || env.seen("/studio/poll").length === 3);
  assert.deepEqual(env.views.at(-1).status, { state: "connected", expiresAt });
  assert.equal(env.seen("/studio/close").length, 0);
  assert.equal(env.seen("/studio/result").length, 0);
  assert.equal(env.sends.length, 0);

  const renewed = await env.take("/studio/poll");
  assert.equal(renewed.body.lease, registration.body.lease);
  const liveCall = { id: "renewed", name: "scene_state" };
  renewed.resolve(poll({ expiresAt, call: liveCall, startBy: Date.now() + 1_000 }));
  const result = await env.take("/studio/result");
  assert.equal(result.body.id, liveCall.id);
  assert.equal(result.body.lease, registration.body.lease);
  assert.deepEqual(env.sends.map(send => send.name), [liveCall.name]);
  result.resolve(reply(204));
  assert.equal(env.seen("/studio/close").length, 0);
});

test("OAuth still waits for pairing after a delayed poll from an expired lease", async t => {
  const { env, registration } = await pairOAuth(t);
  const delayed = await env.take("/studio/poll");
  const leaseUntil = Date.now() + 35_000;
  env.tick(36_000);
  delayed.resolve(poll({ status: "waiting" }, leaseUntil));
  await until(() => env.state() === "waiting" || env.state() === "error");
  assert.equal(env.state(), "waiting");
  assert.equal((await env.take("/studio/poll")).body.lease, registration.body.lease);
  assert.equal(env.seen("/studio/close").length, 0);
});

test("OAuth reports normal authorization expiry for a delayed poll with an expired grant timestamp", async t => {
  const { env } = await pairOAuth(t);
  const delayed = await env.take("/studio/poll");
  const expiresAt = Date.now() + 4 * 60 * 60_000;
  env.tick(4 * 60 * 60_000);
  delayed.resolve(poll({ expiresAt, call: { id: "expired-grant", name: "scene_state" }, startBy: expiresAt }));
  await until(() => env.state() === "error");
  assert.match(env.views.at(-1).status.error, /连接授权已到期/);
  assert.equal(env.sends.length, 0);
  assert.equal(env.seen("/studio/poll").length, 1);
  (await env.take("/studio/close")).resolve(reply(410));
});

test("a local poll with an expired lease loses the old mount and automatically registers a new lease", async t => {
  const env = browser(t);
  env.mount();
  (await env.take("/health")).resolve(health());
  const original = await env.take("/studio/connect");
  // Leave the registration watchdog live to exercise expiry of the response header itself.
  original.resolve(Response.json({ mode: "local", status: "connected", leaseUntil: Date.now() + 60_000 }, { status: 201 }));
  const delayed = await env.take("/studio/poll");
  const leaseUntil = Date.now() + 35_000;
  env.tick(36_000);
  delayed.resolve(poll({ call: { id: "expired-local", name: "scene_state" }, startBy: leaseUntil }, leaseUntil));
  await until(() => env.state() === "retrying" || env.state() === "error");
  assert.equal(env.state(), "retrying");
  assert.equal(env.sends.length, 0);
  const close = await env.take("/studio/close");
  assert.deepEqual(close.body, { lease: original.body.lease });
  close.resolve(reply(410));
  env.tick(500);
  const replacement = await connect(env);
  assert.notEqual(replacement.body.lease, original.body.lease);
  await ready(env);
});

for (const header of [0, -1, "NaN", null]) {
  test("poll rejects malformed lease timestamp " + String(header), async t => {
    const env = browser(t);
    env.mount();
    await connect(env);
    (await env.take("/studio/poll")).resolve(poll({}, header));
    await until(() => env.state() === "error");
    assert.match(env.views.at(-1).status.error, /协议不匹配/);
    (await env.take("/studio/close")).resolve(reply(204));
    assert.equal(env.seen("/studio/poll").length, 1);
  });
}

for (const expiresAt of [undefined, 0, -1, "1800000001000"]) {
  test("OAuth rejects malformed grant timestamp " + String(expiresAt), async t => {
    const { env } = await pairOAuth(t);
    (await env.take("/studio/poll")).resolve(poll({ expiresAt }));
    await until(() => env.state() === "error");
    assert.match(env.views.at(-1).status.error, /协议不匹配/);
    (await env.take("/studio/close")).resolve(reply(204));
  });
}

test("draining and a long outage back off while a visible event wakes the single local attempt", async t => {
  const env = browser(t);
  env.mount();
  (await env.take("/health")).resolve(health("local", "standalone", false));
  await until(() => env.state() === "retrying");
  for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]) {
    env.tick(delay - 1);
    assert.equal(env.seen("/health").filter(request => !request.taken).length, 0);
    env.tick(1);
    (await env.take("/health")).reject(new TypeError("network down"));
    await until(() => env.state() === "retrying");
  }
  env.tick(29_999);
  assert.equal(env.seen("/health").filter(request => !request.taken).length, 0);
  env.document.dispatchEvent(new Event("visibilitychange"));
  await connect(env);
  await ready(env);
});

test("watchdog retires a sleeping window before a late poll can dispatch a render", async t => {
  const env = browser(t);
  env.mount();
  await connect(env);
  const late = await env.take("/studio/poll");
  env.tick(35_000);
  assert.equal(late.options.signal.aborted, true);
  late.resolve(poll({ call: { id: "late-render", name: "scene_render" }, startBy: Date.now() + 1_000, finishBy: Date.now() + 10_000 }));
  (await env.take("/studio/close")).resolve(reply(410));
  assert.equal(env.sends.length, 0);
  env.tick(500);
  await connect(env);
  await ready(env);
});

test("result 413 reuses the call and replaces its payload with a bounded error", async t => {
  const env = browser(t);
  env.mount();
  await connect(env);
  (await env.take("/studio/poll")).resolve(poll({ call: { id: "large", name: "scene_state" }, startBy: Date.now() + 5_000 }));
  const first = await env.take("/studio/result");
  first.resolve(reply(413));
  const fallback = await env.take("/studio/result");
  assert.deepEqual(first.options.headers, fallback.options.headers);
  assert.equal(fallback.body.id, first.body.id);
  assert.equal(fallback.body.result.error.code, "result_too_large");
  fallback.resolve(reply(204));
  assert.equal(env.sends.length, 1);
});

test("local Web hosting auto-mounts on its own dynamic port and paused Web can still discover its mode", async t => {
  const env = browser(t, { url: "http://127.0.0.1:5263", meta: ["same-origin"], saved: "false" });
  const controls = env.mount();
  (await env.take("/health")).resolve(health("local", "web"));
  await until(() => env.state() === "paused");
  assert.equal(env.seen("/studio/connect").length, 0);
  controls.resume();
  const req = await connect(env, health("local", "web"));
  assert.equal(req.address, "http://127.0.0.1:5263/studio/connect");
  assert.equal(env.views.at(-1).address, "http://127.0.0.1:5263/mcp");
  await ready(env);
});
