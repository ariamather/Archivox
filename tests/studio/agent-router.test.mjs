import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { build } from "esbuild";
import { bindProviderProposal, toolLeaf, wireCall } from "../../apps/relay/catalog.mjs";
import runtime from "../../apps/relay/generated/catalog.runtime.json" with { type: "json" };
import { readProgramCapabilities } from "../../packages/workflow-kernel/src/programCapabilities.ts";
import { fileURLToPath, pathToFileURL } from "node:url";

// The storage dependency uses TypeScript parameter properties and is bundled by Vite in Studio.
const { outputFiles: [router] } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
    export { SceneHistory } from "./packages/core/src/index.ts";
    export { decodeProjectCommit, planProjectCommit, projectCommitDigest, projectRowsFromSnapshot } from "./apps/studio/src/projectPersistenceProtocol.ts";
    export { commitEdit, prepareProgramEdit, readStrictProgramPreview } from "./apps/studio/src/agentEditCandidates.ts";
    export { readEditReceipt, runSessionAgentAction } from "./apps/studio/src/agentOperations.ts";
    export { forgetPreview } from "./apps/studio/src/agent/router/previews.ts";
    export { bindings } from "./apps/studio/src/agent/router/bindings.ts";
    export { dispatch, relayDispatch } from "./apps/studio/src/agent/router/dispatch.ts";
    export { captureDeadline, detachedCaptures, preparePng } from "./apps/studio/src/agentCapture.ts";
    export { runKeyedWorkflow } from "./apps/studio/src/agent/router/workflowEdits.ts";
    export { agentAuthority, editHost } from "./apps/studio/src/agent/router/edits.ts";
    export { connectAgentRelay } from "./apps/studio/src/agentRelay.ts";
    export { resolveCall } from "./apps/studio/src/agent/router/resolve.ts";
    export { acceptsInboxScope, bindCall, captureInboxScope } from "./apps/studio/src/agent/router/scope.ts";
  ` },
  bundle: true, format: "esm", platform: "node", write: false, target: "es2022",
});
const temp = mkdtempSync(join(tmpdir(), "studio-agent-router-test-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const moduleFile = join(temp, "router.mjs");
writeFileSync(moduleFile, router.contents);
const { bindings, forgetPreview, dispatch, resolveCall, acceptsInboxScope, bindCall, captureInboxScope, SceneHistory,
  decodeProjectCommit, planProjectCommit, projectCommitDigest, projectRowsFromSnapshot, commitEdit, agentAuthority, editHost, prepareProgramEdit, readStrictProgramPreview, runKeyedWorkflow,
  captureDeadline, detachedCaptures, preparePng, connectAgentRelay, relayDispatch, readEditReceipt, runSessionAgentAction } =
  await import(pathToFileURL(moduleFile));

const projectId = "house";
const revision = 3;
const cell = { x: 0, y: 0, z: 0 };
const selection = { min: cell, max: cell };
const deferred = () => Promise.withResolvers();
const general = { kind: "model", profile: "general", context: { selection: true, allowImages: true } };
const mcp = { kind: "mcp" };

function fixture({ initialState = "minecraft:spruce_stairs[facing=east]", blockCatalog } = {}) {
  const remote = { id: "archivox-local-mcp-v1", mountId: "first-mount", controller: new AbortController(),
    binding: { session: "scene-1", projectId, projectTitle: "Cabin" } };
  const provider = new AbortController();
  let relay = remote, mounted = true;
  const log = [];
  const state = { projectId, revision, contextRevision: 1, size: { width: 2, length: 2, height: 2 }, blockCatalog };
  const model = { buildContext: state, selectionKey: "box", scopeKey: "3:1:box" };
  const history = new SceneHistory([{ ...cell, state: initialState }]);
  const workspace = {
    session: "scene-1", relayHandoff: { current: null }, model,
    tools: {
      readyRender: async () => {},
      acquireConfirmedRead(session) {
        const scope = this.read(session);
        return { scope, model, snapshot: { head: { generation: revision }, size: state.size },
          resources: {}, isCurrentSession: () => workspace.session === session };
      },
      read: session => {
        assert.equal(session, workspace.session);
        return { projectId, generation: revision, selectionRevision: 1, selection, scene: history, windowSessionId: session };
      },
      decorateInboxResult: async (_session, name, result, owner) => {
        log.push({ name, owner });
        return result;
      },
    },
    runWorkflowTool: async (name, args, caller, signal, owner) => {
      log.push({ name, args, caller, owner });
      signal.throwIfAborted();
      return { caller, owner };
    },
  };
  const host = { readLatest: () => workspace, readRelay: () => relay, mounted: () => mounted,
    providerOwner: "model-owner", providerSignal: () => provider.signal };
  const previews = {
    staged: { current: undefined }, show() {},
    discard() { previews.staged.current = undefined; },
    beginApply: () => (_item, receipt) => log.push(receipt), finishApply() {},
  };
  const inbox = { current: null };
  const router = { previews, captureInbox: (call, run) => captureInboxScope(inbox, provider, call, run) };
  const bind = (intent = mcp, signal) => bindCall(host, intent.kind === "mcp" ? relay : host.providerOwner, intent, signal);
  const route = async (intent, name, args, signal) => dispatch(router, resolveCall(bind(intent, signal), name, args));
  return { model, workspace, remote, provider, host, previews, inbox, log, bind, route, router,
    disconnect() { relay = null; remote.controller.abort(); },
    replaceRelay(next) { relay = next; },
    unmount() { mounted = false; } };
}

const extension = (domain, action, args = {}) => ({ domain, action, args });

test("program discovery routes only supported topics and examples by engine", async () => {
  const { route } = fixture();
  const capabilities = args => route(mcp, "domain_call", extension("program", "capabilities", args));
  const index = await capabilities({});
  assert.equal(index.engine, "scoped_v2");
  assert.equal(index.version, 7);
  assert.equal(index.limits.timeoutMs, 8000);
  assert.deepEqual(Object.keys(index.topicIndex), ["core", "curves", "shells", "surface", "circulation"]);
  assert.equal(index.topics, undefined);
  assert.deepEqual(index.topicIndex.circulation.methods, ["voxel.stairRun"]);
  assert.ok(index.topicIndex.core.methods.includes("voxel.noise"));
  assert.match(index.topicIndex.core.summary, /voxel\.clearOwn.*minecraft:air/);
  assert.match(index.topicIndex.shells.summary, /On roofs, voxel\.fieldShell with finish:\{mode:"forms"\} automatically smooths slopes and curved height-field transitions with available stairs and slabs/);
  const schema = await route(mcp, "domain_describe", { domain: "program", action: "capabilities" });
  assert.deepEqual(schema.inputSchema.properties.topic.enum, Object.keys(index.topicIndex));
  assert.deepEqual(schema.inputSchema.properties.topics.items.enum, schema.inputSchema.properties.topic.enum);

  const one = await capabilities({ topic: "curves" });
  assert.deepEqual(Object.keys(one.topics), ["curves"]);
  const { curves, ...remaining } = index.topicIndex;
  assert.deepEqual(one.topicIndex, remaining);
  for (const entry of Object.values(one.topicIndex)) assert.deepEqual(Object.keys(entry), ["summary", "methods"]);
  assert.ok(one.topicIndex.core.methods.includes("voxel.size"));
  assert.ok(one.topicIndex.core.methods.includes("voxel.palette"));
  assert.equal(one.topics.curves.returns, "undefined");
  const { topics: { circulation } } = await capabilities({ topic: "circulation" });
  assert.deepEqual(Object.keys(circulation.api), ["voxel.stairRun(path,options)"]);
  assert.deepEqual(Object.keys(circulation.paths), ["straight", "switchback", "spiral"]);
  assert.match(circulation.paths.straight, /Descend with \{from:\[12,5,6\],to:\[3,1,6\]\}/u);
  assert.match(circulation.paths.switchback, /Conflicting retraces report a world cell/u);
  assert.match(circulation.paths.spiral, /square coil.*exact flat-row heights/u);
  assert.match(circulation.permissions, /visible locked host/u);
  assert.equal(circulation.returns, "undefined");
  const four = await capabilities({ topics: ["surface", "shells", "curves", "core"] });
  assert.deepEqual(Object.keys(four.topics), ["core", "curves", "shells", "surface"]);
  assert.deepEqual(four.topicIndex, { circulation: index.topicIndex.circulation });
  assert.equal(four.topics.shells.summary, index.topicIndex.shells.summary);
  assert.match(four.topics.core.api["voxel.guide(id)"], /world-space ellipse guide.*inside transformed/u);
  assert.match(four.topics.core.api["voxel.template(x,y,z,{state,cells})"], /mirrors map slots and supported copied states/u);
  assert.match(four.topics.shells.api["voxel.loft(source,state,options?)"], /\{guideId\} in world space.*local to the innermost transformed/u);
  assert.match(four.topics.shells.loft, /Unequal vertex counts use matching winding/u);
  assert.match(four.topics.shells.faceLoft.cavity, /solid closed tips/u);
  assert.match(four.topics.shells.faceLoft.openings, /half-open integer world Y/);
  assert.match(four.topics.shells.fieldShell.options, /including glass, stained glass and tinted glass/u);
  assert.match(four.topics.shells.fieldShell.heightPair, /independent full backing/u);
  assert.ok(four.topics.core.recipes.includes("mirrored_arcade_ring"));
  assert.deepEqual(four.topics.surface.recipes, ["masonry_glyph"]);
  assert.deepEqual(await capabilities({ topics: ["shells", "curves", "shells"] }),
    await capabilities({ topics: ["curves", "shells"] }));
  for (const invalid of [{ topic: "classic" }, { topic: "missing" }, { topic: null }, { topics: [] },
    { topics: ["core", "core", "core", "core", "core"] }, { topics: "core" }, { topics: ["core", 1] },
    { topic: "curves", topics: ["shells"] }, { other: "curves" }]) {
    await assert.rejects(capabilities(invalid), /\$\.args/);
    assert.throws(() => readProgramCapabilities(invalid));
  }

  const workflowModel = { kind: "model", profile: "workflow", context: {} };
  const example = args => route(workflowModel, "domain_call", extension("program", "example", args));
  const listed = (await example({})).examples;
  const exampleSchema = await route(workflowModel, "domain_describe", { domain: "program", action: "example" });
  assert.deepEqual(exampleSchema.inputSchema.properties.id.enum, listed.map(({ id }) => id));
  assert.ok(listed.every(({ engine }) => engine === "scoped_v2"));
  const standalone = await example({ id: "standalone_plot" });
  assert.match(standalone.code, /voxel\.scope\("plot"/u);
  assert.deepEqual(index.example, standalone);
  const pavilion = await example({ id: "lantern_pavilion" });
  assert.equal(pavilion.engine, "scoped_v2");
  assert.equal(pavilion.fixture.guideId, "pavilion");
  assert.equal(pavilion.code.length, listed.find(({ id }) => id === pavilion.id).sourceCharacters);
  const tower = await example({ id: "canton_tower_loft" });
  assert.equal(tower.engine, "scoped_v2");
  assert.equal(tower.fixture.macro.guides[0].loftProfile.kind, "ellipse");
  const stairs = await example({ id: "switchback_stair" });
  assert.equal(stairs.engine, "scoped_v2");
  assert.equal(stairs.fixture.delivery.kind, "walkable");
  assert.deepEqual(stairs.fixture.delivery.targets.map(({ id }) => id), ["first_turn", "return_landing", "top_exit"]);
  assert.equal(stairs.code.length, listed.find(({ id }) => id === stairs.id).sourceCharacters);
  for (const [id, syntax] of [["staggered_tower_windows", 'join:"face"'], ["mirrored_arcade_ring", "mirrorX"], ["masonry_glyph", "replaceWhere"]]) {
    const recipe = await example({ id });
    assert.equal(recipe.engine, "scoped_v2");
    assert.equal(recipe.code.length, listed.find(entry => entry.id === id).sourceCharacters);
    assert.ok(recipe.code.includes(syntax));
  }
  for (const id of ["missing", "erebor", "pagoda"]) await assert.rejects(example({ id }), /\$\.args\.id/);
});

test("each catalog leaf resolves to exactly one Studio handler", () => {
  const { bind } = fixture();
  const keys = [];
  for (const leaf of Object.values(runtime.leaves)) {
    if (leaf.id === "domain_call") continue;
    const call = wireCall(leaf, leaf.example);
    const resolved = resolveCall(bind(), call.name, call.arguments);
    assert.equal(resolved.leaf.handlerKey, leaf.id);
    assert.equal(typeof bindings[leaf.id], "function");
    keys.push(resolved.leaf.handlerKey);
  }
  assert.deepEqual(Object.keys(bindings).sort(), keys.sort());
});

test("Studio checks schema and model profile before dispatch, with caller sourced from the host", async () => {
  const { bind, route, log, workspace } = fixture();
  assert.throws(() => resolveCall(bind(), "unknown", {}), /advertised tool/);
  assert.throws(() => resolveCall(bind(), "scene_state", { owner: "archivox-local-mcp-v1" }), /\$.owner/);
  const get = extension("workflow", "get");
  await assert.rejects(route(mcp, "domain_call", extension("workflow", "get", { caller: "user" })), /\$.args.caller/);
  const model = { kind: "model", profile: "workflow", context: {} };
  const create = wireCall(toolLeaf("workflow.create"), toolLeaf("workflow.create").example).arguments;
  await assert.rejects(route(model, "domain_call", create), /available action/);
  await assert.rejects(route(model, "domain_call", extension("inbox", "post", { text: "unexpected effect" })), /available action/);
  await assert.rejects(route(model, "domain_call", extension("workflow", "get", { caller: "user" })), /\$.args.caller/);
  await assert.rejects(route(model, "domain_call", extension("workflow", "view", toolLeaf("workflow.view").example)), /available action/);
  assert.deepEqual(await route(model, "domain_call", get), { caller: "provider", owner: "model-owner" });
  assert.equal(resolveCall(bind({ kind: "workflowCreate" }), "domain_call", create).leaf.id, "workflow.create");
  assert.deepEqual(await route(mcp, "domain_call", get), { caller: "mcp", owner: "archivox-local-mcp-v1" });
  assert.deepEqual(log.map(({ caller }) => caller), ["provider", "mcp"]);
  const workflowService = workspace.runWorkflowTool;
  delete workspace.runWorkflowTool;
  await assert.rejects(route(mcp, "domain_call", get), /未加载模块化工作流/);
  workspace.runWorkflowTool = workflowService;

  const review = { kind: "model", profile: "reviewOnly", context: { allowImages: true } };
  const args = toolLeaf("scene_custom").example;
  const preview = resolveCall(bind(review), "scene_render", args);
  assert.equal(preview.leaf.effect, "read");
  assert.throws(() => resolveCall(bind(review), "scene_render", { ...args, download: true, opId: "download" }), /unavailable/);
  assert.throws(() => resolveCall(bind(general), "domain_call", extension("project", "create", toolLeaf("project.create").example)), /未获准/);
  assert.equal(resolveCall(bind({ kind: "confirm", context: {} }), "domain_call",
    extension("project", "create", toolLeaf("project.create").example)).leaf.effect, "durable");
});

test("resize forwards valid guarded arguments only through an authorized keyed project binding", async () => {
  const { workspace, route } = fixture();
  const sample = toolLeaf("project.resize").example;
  const args = { ...sample, guards: { projectId, revision, contextRevision: 1 } };
  const attempts = [];
  workspace.tools.runProjectTool = async (session, action, payload, _transfer, authority) => {
    authority.verify();
    attempts.push([session, action, payload, authority.projectId, authority.owner]);
    return { projectId };
  };
  const resize = (intent, input = args) => route(intent, "domain_call", extension("project", "resize", input));
  for (const [input, path] of [
    [{ ...args, targetId: projectId }, "targetId"],
    [{ ...args, widthDelta: 2 }, "widthDelta"],
    [{ ...args, force: true }, "force"],
    [{ ...args, crop: true }, "crop"],
    [{ ...args, expectedRevision: 3 }, "expectedRevision"],
    [{ ...args, size: { ...args.size, origin: {} } }, "size.origin"],
    [{ ...args, size: { ...args.size, width: 0 } }, "size.width"],
    [{ ...args, size: { ...args.size, height: 2.5 } }, "size.height"],
    [{ ...args, size: { ...args.size, length: 769 } }, "size.length"],
    [{ ...args, size: undefined }, "size"],
    [{ ...args, opId: "wrong id" }, "opId"],
    [{ ...args, guards: { ...args.guards, projectId: "x".repeat(81) } }, "guards.projectId"],
    [{ ...args, guards: { ...args.guards, revision: -1 } }, "guards.revision"],
    [{ ...args, guards: { ...args.guards, contextRevision: "1" } }, "guards.contextRevision"],
    [{ ...args, guards: { ...args.guards, selectionRevision: 1 } }, "guards.selectionRevision"],
  ]) await assert.rejects(resize(mcp, input), error => error.message.includes("$.args." + path));
  for (const profile of ["reviewOnly", "materialOnly", "workflow"]) {
    await assert.rejects(resize({ kind: "model", profile, context: {} }), /available action/);
  }
  await assert.rejects(resize(general), /未获准/);
  assert.deepEqual(attempts, []);
  assert.deepEqual(await resize(mcp), { projectId });
  assert.deepEqual(await resize({ kind: "confirm", context: {} }), { projectId });
  assert.deepEqual(attempts, ["archivox-local-mcp-v1", "model-owner"].map(owner => ["scene-1", "project.resize", args, projectId, owner]));
});

test("pending scope checks cancel a disconnected read and reject an asynchronous selection change", async () => {
  const first = fixture();
  const picture = deferred();
  first.workspace.tools.readView = (_session, _view, { signal }) => {
    assert.equal(signal.aborted, false);
    return picture.promise;
  };
  const pending = first.route(mcp, "scene_render", toolLeaf("scene_direction").example);
  first.disconnect();
  picture.resolve({ image: "too late" });
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(first.log, []);

  const second = fixture();
  const changed = deferred();
  const started = deferred();
  second.workspace.tools.readView = () => { started.resolve(); return changed.promise; };
  const view = second.route(general, "scene_render", toolLeaf("scene_direction").example);
  await started.promise;
  const read = second.workspace.tools.read;
  second.workspace.tools.read = session => ({ ...read(session), selectionRevision: 2 });
  changed.resolve({ image: "stale selection" });
  await assert.rejects(view, /选区或工程已更改/);
  assert.deepEqual(second.log, []);
});

test("both render routes propagate absolute expiry and reject a late read after a project switch", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const source of ["scene", "viewport"]) {
    const { host, router, workspace, remote } = fixture();
    const send = relayDispatch(host, router, remote);
    const acquired = deferred();
    const release = deferred();
    const deadline = captureDeadline(Date.now() + 120_000);
    t.after(deadline.dispose);
    const prepare = async (_session, _request, guard) => {
      acquired.resolve(guard);
      await release.promise;
      return preparePng(new Blob([new Uint8Array([1])], { type: "image/png" }), guard, {}, "test.png",
        () => { throw new Error("A read must never save"); });
    };
    workspace.tools.prepareScene = workspace.tools.prepareViewport = prepare;
    const result = send("scene_render", { source, revision }, deadline.signal);
    const guard = await acquired.promise;
    assert.equal(guard.signal.aborted, false);
    if (source === "scene") t.mock.timers.tick(120_000);
    else workspace.session = "switched-project";
    const rejected = assert.rejects(result, source === "scene" ? { name: "TimeoutError" } : /工程已切换/);
    release.resolve();
    await rejected;
    assert.equal(guard.signal.aborted, source === "scene");
  }
});

test("detached captures discard cancelled waiters and continue after a rejected predecessor", async () => {
  const started = deferred();
  const stop = deferred();
  const order = [];
  const first = detachedCaptures.run(undefined, async () => {
    order.push("first");
    started.resolve();
    return stop.promise;
  });
  const cancelled = new AbortController();
  const second = detachedCaptures.run(cancelled.signal, async () => { order.push("second"); });
  const third = detachedCaptures.run(undefined, async () => { order.push("third"); });
  await started.promise;
  cancelled.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.deepEqual(order, ["first"]);
  stop.reject(new Error("encoder failed"));
  await assert.rejects(first, /encoder failed/);
  await third;
  assert.deepEqual(order, ["first", "third"]);
});

function responseQueue() {
  const items = [];
  let waiter;
  return {
    push(value) {
      if (!waiter) return items.push(value);
      const resolve = waiter;
      waiter = undefined;
      resolve(value);
    },
    pop() { return items.length ? Promise.resolve(items.shift()) : new Promise(resolve => { waiter = resolve; }); },
  };
}

test("Studio reuses an in-flight render result on redelivery and drops it when the relay acknowledges", async t => {
  const polls = responseQueue(), posts = responseQueue();
  const result = { image: { mimeType: "image/png", data: "iVBORw0KGgo=" } };
  const expiresAt = Date.now() + 4 * 60 * 60_000;
  const call = { id: "retained-call-test", name: "scene_render", args: { source: "scene", revision } };
  const item = { status: "connected", expiresAt, call, startBy: Date.now() + 35_000, finishBy: Date.now() + 120_000 };
  const response = () => Response.json(item, { headers: { "X-Voxel-Lease-Until": String(Date.now() + 35_000) } });
  const put = Map.prototype.set;
  let entries;
  t.mock.method(Map.prototype, "set", function (key, value) {
    if (key === call.id) entries = this;
    return put.call(this, key, value);
  });
  const previous = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  Object.assign(globalThis, { window: new EventTarget(), document: new EventTarget(), location: new URL("http://127.0.0.1:4175") });
  t.after(() => Object.assign(globalThis, previous));
  let sends = 0;
  t.mock.method(globalThis, "fetch", (url, { body, signal }) => {
    const path = new URL(url).pathname;
    if (path === "/studio/connect") return Response.json({ mode: "oauth", expiresAt, code: "12345-ABCDE" }, { status: 201 });
    if (path === "/studio/close") return new Response(null, { status: 204 });
    const exchange = deferred();
    signal.addEventListener("abort", () => exchange.reject(signal.reason), { once: true });
    if (path === "/studio/poll") polls.push(exchange);
    else posts.push({ ...exchange, body: JSON.parse(body) });
    return exchange.promise;
  });
  const close = connectAgentRelay({
    endpoint: { base: "http://127.0.0.1:4175", surface: "web" }, expectedMode: "oauth",
    sessionId: "window", projectId, projectTitle: "Cabin", onStatus() {},
    signal: new AbortController().signal,
    readBinding: () => ({ projectId, projectTitle: "Cabin" }),
    dispatch: async () => { sends++; return result; },
  });
  t.after(close);
  (await polls.pop()).resolve(response());
  const post = await posts.pop();
  assert.deepEqual(post.body.result, result);
  (await polls.pop()).resolve(response());
  const afterRedelivery = await polls.pop();
  assert.equal(sends, 1);
  assert.equal(entries.get(call.id).sending, true);
  assert.equal(await entries.get(call.id).result, result);
  post.resolve(new Response(null, { status: 503 }));
  const retry = await posts.pop();
  assert.deepEqual(retry.body, post.body);
  assert.equal(await entries.get(call.id).result, result);
  retry.resolve(new Response(null, { status: 204 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(entries.get(call.id), null);
  afterRedelivery.resolve(response());
  await polls.pop();
  assert.equal(sends, 1);
  assert.equal(entries.get(call.id), null);
  await close();
});

test("only the transferring invocation can return across a protected session handoff", async () => {
  const { remote, route, unmount, workspace } = fixture();
  const started = deferred();
  const oldRead = deferred();
  workspace.tools.runInboxTool = () => { started.resolve(); return oldRead.promise; };
  const old = route(mcp, "domain_call", extension("inbox", "wait", { afterContextRevision: 1 }));
  await started.promise;
  const target = "next-project";
  workspace.tools.runProjectTool = async (session, name, args, transfer) => {
    assert.equal(name, "project.select");
    transfer(args.id);
    assert.deepEqual(workspace.relayHandoff.current, { target, connection: remote });
    workspace.relayHandoff.current = null;
    assert.equal(session, "scene-1");
    unmount();
    workspace.session = "scene-2";
    remote.binding = { session: workspace.session, projectId: target, projectTitle: "New Cabin" };
    return { switched: true, projectId: target, name: "New Cabin" };
  };
  assert.deepEqual(await route(mcp, "domain_call", extension("project", "select", { ...toolLeaf("project.select").example, id: target })), { switched: true, projectId: target, name: "New Cabin" });
  oldRead.resolve({ contextRevision: 1 });
  await assert.rejects(old, /工程已切换/);
});

function fixtureProject(history) {
  return projectRowsFromSnapshot(history.exportSnapshot(), { id: projectId, baseId: "base", generation: revision,
    summary: { title: "Project", size: { width: 2, height: 2, length: 2 }, updated: 1 } }, () => crypto.randomUUID());
}

function installAgentStore(t, rows, workflow) {
  let head = rows.head;
  const writes = [];
  const receipts = new Map();
  const requestReceipts = new Map();
  const builtin = globalThis.window;
  globalThis.window = { __TAURI__: { core: { async invoke(command, args) {
    if (command === "library_get") {
      if (args.creationOpId) return null;
      if (args.projectHistory) return { ...rows, head };
      return args.keys.map(({ store, id }) => store === "projects" ? id === head.id ? head : null :
        store === "workflowRuns" ? workflow ?? null : store === "agentReceipts" ? receipts.get(id) ?? null : store === "projectCommitReceipts" ? requestReceipts.get(id) ?? null : null);
    }
    assert.equal(command, "library_commit");
    const request = decodeProjectCommit(args.projectCommit);
    const plan = planProjectCommit(request, await projectCommitDigest(args.projectCommit), { current: head });
    assert.equal(plan.result.status, "committed");
    writes.push(plan);
    head = plan.projects[0]?.value ?? head;
    for (const row of plan.writes) receipts.set(row.id, row.value);
    requestReceipts.set(plan.result.receipt.id, plan.result.receipt);
    return plan.result;
  } } } };
  t.after(() => { globalThis.window = builtin; });
  return writes;
}

function mockEditStorage(t, workspace) {
  const read = workspace.tools.read;
  const history = read(workspace.session).scene;
  const rows = fixtureProject(history);
  workspace.tools.read = session => ({ ...read(session), projectScene: { head: rows.head, history } });
  workspace.tools.commitCandidate = (session, authority, request) => commitEdit({
    ...authority, read: () => ({ build: { ...workspace.model.buildContext, projectScene: { head: rows.head, history } },
      selection: workspace.tools.read(session) }),
  }, request);
  return installAgentStore(t, rows);
}

test("a render that expires after claiming but before invoking can retry the same input", async t => {
  const { workspace } = fixture();
  const writes = installAgentStore(t, fixtureProject(workspace.tools.read(workspace.session).scene));
  const authority = { projectId, owner: "save-owner", windowId: workspace.session, verify() {} };
  const input = { opId: "skipped-save", action: "scene_render", args: { source: "scene", revision, download: true } };
  let started = false, saves = 0;
  const late = new DOMException("expired after the intent write", "TimeoutError");
  const first = runSessionAgentAction(authority, input, "external", {
    started: () => started,
    async save(claim) { await claim(); throw late; },
  });
  await assert.rejects(first, { name: late.name, message: late.message });
  assert.equal((await readEditReceipt(authority, input)).status, "expired");
  const save = {
    started: () => started,
    async save(claim) {
      await claim();
      started = true;
      saves++;
      return { downloaded: true };
    },
  };
  await assert.rejects(runSessionAgentAction(authority, { ...input, args: { ...input.args, revision: revision + 1 } }, "external", save),
    { code: "op_id_conflict" });
  assert.deepEqual(await runSessionAgentAction(authority, input, "external", save), { downloaded: true });
  assert.equal((await readEditReceipt(authority, input)).status, "committed");
  assert.deepEqual(await runSessionAgentAction(authority, input, "external", save), { downloaded: true, replayed: true });
  assert.equal(saves, 1);
  assert.equal(writes.length, 4);
});

test("material preview injects trusted guards and a matching apply replays once for its owner", async t => {
  const { bind, previews, route, router, workspace } = fixture();
  const writes = mockEditStorage(t, workspace);
  const input = { fromBlockId: "minecraft:spruce_stairs", toBlockId: "minecraft:dark_oak_stairs" };
  const binding = { opId: "stage-id", guards: { projectId, revision, contextRevision: 1, selectionRevision: 1 } };
  const local = bind({ kind: "proposal", profile: "materialOnly", context: { selection: true } });
  assert.equal(bindProviderProposal({ ...input, opId: "injected" }, binding), undefined);
  const staged = bindProviderProposal(input, binding);
  const preview = await dispatch(router, resolveCall(local, staged.name, staged.arguments));
  assert.equal(preview.diff.changed, 1);
  assert.equal(previews.staged.current.owner, "model-owner");
  await assert.rejects(route(mcp, "edit_preview", staged.arguments), /另一个协作入口/);

  const approved = { kind: "applyPreview" };
  const args = { opId: "commit-id", previewId: preview.previewId };
  const first = route(approved, "edit_commit", args);
  const duplicate = route(approved, "edit_commit", args);
  const result = await first;
  assert.equal(result.receipt.opId, args.opId);
  assert.equal(result.receipt.after, revision + 1);
  assert.equal(result.receipt.replayed, false);
  assert.deepEqual(await duplicate, { receipt: { ...result.receipt, replayed: true } });
  assert.equal(writes.length, 1);
  assert.equal(previews.staged.current, undefined);
});

test("MCP stages and commits the exact material catalog example once", async t => {
  const edit = toolLeaf("edit_material").example.edit;
  const stone = "minecraft:stone", bricks = "minecraft:bricks";
  assert.deepEqual(edit, { kind: "material", fromBlockId: stone, toBlockId: bricks });
  const { route, workspace, remote, replaceRelay } = fixture({ initialState: stone });
  const writes = mockEditStorage(t, workspace);
  const { guards } = await route(mcp, "scene_selection", {});
  const read = () => route(mcp, "scene_read_blocks", { positions: [cell] });
  const before = await read();
  assert.equal(before.blocks[0].state, stone);
  const preview = await route(mcp, "edit_preview", { opId: "catalog-material-stage", guards, edit });
  assert.deepEqual(Object.keys(preview).sort(), ["diff", "expiresAt", "previewId"]);
  assert.deepEqual(preview.diff, {
    range: selection, fromBlockId: stone, toBlockId: bricks, inRange: 1, matched: 1, changed: 1,
    skipped: { total: 0, blockEntity: 0, unsupportedMaterial: 0, unsupportedState: 0, sameMaterial: 0 },
    examples: { changed: [{ position: cell, before: stone, after: bricks }], skipped: [] },
  });
  assert.deepEqual(await read(), before);
  assert.equal(writes.length, 0);

  const commit = { opId: "catalog-material-commit", previewId: preview.previewId };
  const result = await route(mcp, "edit_commit", commit);
  assert.deepEqual(result, { receipt: { opId: commit.opId, action: "edit_commit", scope: "durable", status: "committed",
    projectId, before: guards.revision, after: guards.revision + 1, changed: 1, resultRef: preview.previewId, replayed: false } });
  replaceRelay({ ...remote, mountId: "resumed-mount", controller: new AbortController() });
  remote.controller.abort();
  const recovered = await route(mcp, "edit_receipt", { opId: commit.opId });
  assert.equal(recovered.status, "committed");
  assert.equal(recovered.scope, "durable");
  assert.deepEqual(await route(mcp, "edit_commit", commit), { receipt: { ...result.receipt, replayed: true } });
  await assert.rejects(route(mcp, "edit_commit", { ...commit, previewId: "other-preview" }), { code: "op_id_conflict" });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].edits.map(({ blocks }) => blocks), [[{ ...cell, state: bricks }]]);
});

test("MCP refuses to commit a writable mod preview after the catalog is replaced", async t => {
  const fromBlockId = "minecraft:stone", toBlockId = "fixture:rock/bricks";
  const { model, route, workspace } = fixture({ initialState: fromBlockId, blockCatalog: { [toBlockId]: { states: {} } } });
  const writes = mockEditStorage(t, workspace);
  const { guards } = await route(mcp, "scene_selection", {});
  const preview = await route(mcp, "edit_preview", { opId: "mod-material-stage", guards,
    edit: { kind: "material", fromBlockId, toBlockId } });
  const { previewId } = preview;
  try {
    assert.equal(preview.diff.changed, 1);
    assert.deepEqual(preview.diff.examples.changed, [{ position: cell, before: fromBlockId, after: toBlockId }]);

    model.buildContext.blockCatalog = {};
    await assert.rejects(route(mcp, "edit_commit", { opId: "mod-material-commit", previewId }), { code: "stale_guards" });
  } finally {
    await route(mcp, "edit_discard", { opId: "mod-material-discard", previewId });
  }
  assert.equal(writes.length, 0);
});

test("only the matching inbox context revision survives delayed publication", async () => {
  const { inbox, model, provider, route, workspace } = fixture();
  const inboxResult = deferred();
  workspace.tools.runInboxTool = () => inboxResult.promise;
  const waiting = route(general, "domain_call", extension("inbox", "wait", { afterContextRevision: 1 }));
  assert.equal(acceptsInboxScope(inbox, provider, { ...model, selectionKey: "different" }), false);
  assert.equal(acceptsInboxScope(inbox, provider, { ...model, buildContext: { ...model.buildContext, revision: 4 } }), false);
  inboxResult.resolve({ contextRevision: 2 });
  assert.deepEqual(await waiting, { contextRevision: 2 });
  assert.equal(acceptsInboxScope(inbox, provider, { ...model, scopeKey: "3:2:box" }), true);
  assert.equal(acceptsInboxScope(inbox, provider, { ...model, scopeKey: "3:3:box" }), false);

  const stale = deferred();
  workspace.tools.runInboxTool = () => stale.promise;
  const next = route(general, "domain_call", extension("inbox", "wait", { afterContextRevision: 2 }));
  stale.resolve({ contextRevision: 3 });
  await next;
  assert.equal(acceptsInboxScope(inbox, provider, { ...model, scopeKey: "3:4:box" }), false);
});

test("same owner cannot bind an old connection or reuse temporary previews and uploads after remount", async t => {
  const { bind, host, previews, remote, route, router, workspace, replaceRelay } = fixture();
  const writes = mockEditStorage(t, workspace);
  const oldSend = relayDispatch(host, router, remote);
  const oldCall = bind();
  const { guards } = await route(mcp, "scene_selection", {});
  const preview = await route(mcp, "edit_preview", { opId: "remount-preview", guards,
    edit: { kind: "material", fromBlockId: "minecraft:spruce_stairs", toBlockId: "minecraft:dark_oak_stairs" },
  });
  const uploadId = "test-upload";
  const upload = await route(mcp, "domain_call", extension("project", "upload_chunk", {
    uploadId, opId: "remount-upload", index: 0, total: 1, data: "e30=",
  }));
  assert.deepEqual(upload.missing, []);
  const fresh = { ...remote, mountId: "second-mount", controller: new AbortController() };
  replaceRelay(fresh);
  assert.equal(bind().owner, oldCall.owner);
  assert.equal(bind().session, oldCall.session);
  assert.notEqual(bind().operationWindowId, oldCall.operationWindowId);
  await assert.rejects(oldSend("scene_state", {}, new AbortController().signal), /连接已结束/);
  assert.throws(oldCall.verify, /连接已结束/);
  await assert.rejects(route(mcp, "edit_commit", { opId: "remount-commit", previewId: preview.previewId }), { code: "preview_expired" });
  forgetPreview(previews.staged.current);
  previews.discard();
  const { selectionRevision, ...projectGuards } = guards;
  await assert.rejects(route(mcp, "domain_call", extension("project", "preview_import", {
    uploadId, opId: "remount-import", label: "Old upload", guards: projectGuards,
  })), /Unknown, consumed or expired uploadId/);
  assert.equal(writes.length, 0);
});

test("session handoff receipts follow one local mount through select and disappear for a new mount", async t => {
  const { bind, remote, workspace, replaceRelay } = fixture();
  installAgentStore(t, fixtureProject(workspace.tools.read(workspace.session).scene));
  const old = agentAuthority(bind(), projectId);
  const input = { opId: "select-receipt", action: "project.select", args: { id: "tower" } };
  const reply = { switched: true, projectId: "tower", name: "Tower" };
  assert.deepEqual(await runSessionAgentAction(old, input, "session", async () => reply), reply);
  workspace.model.buildContext.projectId = "tower";
  workspace.session = "scene-2";
  remote.binding = { session: workspace.session, projectId: "tower", projectTitle: "Tower" };
  const adopted = agentAuthority(bind(), "tower");
  assert.equal(adopted.mountId, old.mountId);
  assert.notEqual(adopted.windowId, old.windowId);
  const transferred = await readEditReceipt(adopted, input);
  assert.equal(transferred.status, "committed");
  assert.equal(transferred.resultRef, "tower");
  replaceRelay({ ...remote, mountId: "different-mount", controller: new AbortController() });
  assert.equal((await readEditReceipt(agentAuthority(bind(), "tower"), input)).status, "unknown");
});

test("workflow step receives the frozen mount identity and will not consume a strict preview from the previous mount", async t => {
  const { bind, remote, workspace, replaceRelay } = fixture();
  const original = workspace.tools.read(workspace.session);
  const rows = fixtureProject(original.scene);
  rows.head.summary.workflowMode = "strict_replication";
  workspace.tools.read = () => ({ ...original, projectScene: { head: rows.head, history: original.scene } });
  const run = { runId: "strict-run", runVersion: 4, artifacts: {}, humanApproval: true };
  installAgentStore(t, rows, { projectId, run });
  const node = { runId: run.runId, runVersion: run.runVersion, nodeId: "build.shell" };
  const target = { partId: "wall", guideId: "mass" };
  const bound = { code: "fixture", seed: 42, autoConnect: false, target };
  const guards = { projectId, revision, contextRevision: 1 };
  const old = bind();
  const draft = await prepareProgramEdit(editHost(old, projectId), { opId: "strict-preview", guards, kind: "program", args: target },
    async () => ({ code: bound.code, seed: 42, label: "Bound preview", strict: { source: bound, nodeId: node.nodeId },
      delta: { changes: [], parts: [], writes: 0 } }));
  try {
    const windows = [];
    workspace.runWorkflowTool = async (_name, _args, caller, _signal, owner, _mutation, windowId) => {
      windows.push(windowId);
      const source = await readStrictProgramPreview(workspace.model.buildContext, { owner, windowId, caller }, draft.previewId, node, target);
      return source ? { source } : { error: { code: "preview_expired" } };
    };
    const input = { guards, opId: "strict-apply-1", runId: run.runId, expectedRunVersion: run.runVersion, input: { previewId: draft.previewId } };
    assert.deepEqual(await runKeyedWorkflow(old, "workflow.step", input), { source: bound });
    replaceRelay({ ...remote, mountId: "fresh-strict-mount", controller: new AbortController() });
    const fresh = bind();
    assert.deepEqual(await runKeyedWorkflow(fresh, "workflow.step", { ...input, opId: "strict-apply-2" }), { error: { code: "preview_expired" } });
    assert.deepEqual(windows, [old.operationWindowId, fresh.operationWindowId]);
  } finally {
    forgetPreview({ authority: agentAuthority(old, projectId), previewId: draft.previewId });
  }
});
