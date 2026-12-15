import { sceneTargets } from "../fixtures/scene-targets.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { tools as publishedTools, validArguments } from "../../apps/relay/tools.mjs";
import runtime from "../../apps/relay/generated/catalog.runtime.json" with { type: "json" };
import providerFixture from "../fixtures/provider-catalog.json" with { type: "json" };
import retired from "../fixtures/retired-mcp-tools.json" with { type: "json" };
import { resolveInvocation, wireCall } from "../../apps/relay/catalog.mjs";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { createTemplateGraph, firstClassWorkflowTemplates } from "../../packages/core/src/workflowTemplates.ts";
import { readProgramCapabilities } from "../../packages/workflow-kernel/src/programCapabilities.ts";
import { closeTestRelay, startTestRelay, startTestWebRelay } from "../support/test-host.mjs";

const origin = "http://127.0.0.1:4175";
const redirect = "http://127.0.0.1:9987/callback";
const capability = { experimental: { voxelStudioWorkflow: { version: 1 } } };
const presets = ["standard", "exterior", "create_workshop", "replication"];
const publicNames = ["scene_state", "scene_selection", "scene_context", "scene_read_blocks", "scene_parts",
  "scene_inspect", "scene_render", "edit_preview", "edit_commit", "edit_discard", "edit_receipt", "domain_describe", "domain_call"];
const legacyToolsList = { bytes: 13_734, sha256: "18a4175a8354e9e864fba615f10a6621328cbb68516e5ae5cc62fc388e2ffd25" };
const modernToolsList = { bytes: 13_876, sha256: "c7b91da8d432496ce53966c8407f98da446afcbe993f1b0a0800060eb32dee91" };
const workflowActions = ["get", "create", "step", "view", "attach_reference"];
const domainCall = (domain, action, args = {}) => ({ name: "domain_call", arguments: { domain, action, args } });
const workflowCall = (action, args) => domainCall("workflow", action, args);
const describe = (client, args = {}, modern = false) => client.rpc("tools/call", { name: "domain_describe", arguments: args }, modern).then(body => body.result.structuredContent);
const project = { guards: { projectId: "project", revision: 0, contextRevision: 0 } };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN/oAAAAASUVORK5CYII=";

async function setup(t) {
  const relay = await startTestWebRelay({ hostedOAuth: true });
  t.after(() => closeTestRelay(relay));
  return relay.base;
}

function post(url, data, headers = {}) {
  const form = data instanceof URLSearchParams;
  return fetch(url, { method: "POST", redirect: "manual", headers: {
    "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", ...headers,
  }, body: form ? data : JSON.stringify(data) });
}

function rpc(base, resource, token, method, params = {}, modern = false) {
  const version = "2026-07-28";
  const headers = token ? { Authorization: "Bearer " + token } : {};
  if (modern) {
    headers["MCP-Protocol-Version"] = version;
    headers["MCP-Method"] = method;
    if (method === "tools/call") headers["MCP-Name"] = params.name;
    params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version } };
  }
  return post(base + resource, { jsonrpc: "2.0", id: randomUUID(), method, params }, headers);
}

async function connect(base) {
  const path = "/mcp";
  const lease = randomUUID();
  const studio = (route, args) => post(base + "/studio/" + route, { lease, ...args }, { Origin: base });
  const pairing = (await (await studio("connect", { protocol: 2, expectedMode: "oauth",
    sessionId: randomUUID(), projectId: randomUUID(), projectTitle: "OAuth workflow" })).json()).code;
  const reject = await rpc(base, path, undefined, "initialize", { capabilities: capability });
  assert.equal(reject.status, 401);
  const [, metadataURL] = reject.headers.get("WWW-Authenticate").match(/resource_metadata="([^"]+)"/);
  const metadata = await (await fetch(metadataURL)).json();
  assert.equal(metadata.resource, base + path);
  assert.deepEqual(metadata.authorization_servers, [base]);
  const issuer = await (await fetch(metadata.authorization_servers[0] + "/.well-known/oauth-authorization-server")).json();
  const binding = await (await post(issuer.registration_endpoint, { redirect_uris: [redirect] })).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomUUID();
  const start = new URL(issuer.authorization_endpoint);
  start.search = new URLSearchParams({ client_id: binding.client_id, redirect_uri: redirect, response_type: "code",
    code_challenge_method: "S256", code_challenge: challenge, scope: "studio", state, resource: metadata.resource });
  const [, txn] = (await (await fetch(start)).text()).match(/name="txn" value="([^"]+)"/);
  const pages = (data) => post(issuer.authorization_endpoint, new URLSearchParams({ txn, ...data }));
  const preview = await pages({ pairing });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /OAuth workflow[\s\S]*建筑工作流.*人工断点/);
  const callback = new URL((await pages({ confirm: "yes" })).headers.get("location"));
  assert.equal(callback.searchParams.get("state"), state);
  assert.equal(callback.searchParams.get("iss"), metadata.authorization_servers[0]);
  const exchange = (resource) => post(issuer.token_endpoint, new URLSearchParams({ grant_type: "authorization_code",
    code: callback.searchParams.get("code"), client_id: binding.client_id, redirect_uri: redirect, code_verifier: verifier, resource }));
  assert.equal((await exchange(base + "/mcp/workflow")).status, 400);
  const token = (await (await exchange(metadata.resource)).json()).access_token;
  assert.ok(token);
  return {
    studio, token,
    async rpc(method, params, modern) { return (await rpc(base, path, token, method, params, modern)).json(); },
    async dispatch(result) {
      let call;
      do {
        const response = await studio("poll");
        assert.equal(response.status, 200);
        ({ call } = await response.json());
      } while (!call);
      assert.equal((await studio("result", { id: call.id, result })).status, 204);
      return call;
    },
  };
}

test("local MCP serves the same catalog and dispatches on both wires without Authorization", async t => {
  const relay = await startTestRelay();
  t.after(() => closeTestRelay(relay));
  const { base } = relay;
  const lease = randomUUID();
  const studio = (route, args) => post(base + "/studio/" + route, { lease, ...args }, { Origin: origin });
  const invoke = (method, params, modern) => rpc(base, "/mcp", undefined, method, params, modern);
  for (const modern of [false, true]) {
    const response = await invoke("tools/list", {}, modern);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    const serialized = JSON.stringify(result);
    assert.deepEqual({ bytes: Buffer.byteLength(serialized), sha256: createHash("sha256").update(serialized).digest("hex") },
      modern ? modernToolsList : legacyToolsList);
    const domains = await invoke("tools/call", { name: "domain_describe" }, modern);
    assert.equal((await domains.json()).result.structuredContent.items.length, 9);
  }
  const connected = await studio("connect", { protocol: 2, expectedMode: "local", sessionId: randomUUID(),
    projectId: "local-workflow", projectTitle: "Local workflow" });
  assert.equal(connected.status, 201);
  for (const modern of [false, true]) {
    const pending = invoke("tools/call", { name: "scene_state" }, modern);
    let call;
    do {
      const response = await studio("poll");
      assert.equal(response.status, 200);
      ({ call } = await response.json());
    } while (!call);
    assert.equal(call.name, "scene_state");
    const result = { projectId: "local-workflow" };
    assert.equal((await studio("result", { id: call.id, result })).status, 204);
    assert.deepEqual((await (await pending).json()).result.structuredContent, result);
  }
});

test("the same OAuth grant exposes all domains on both MCP wire versions", async t => {
  const base = await setup(t);
  const client = await connect(base);
  const discovery = await client.rpc("server/discover", {}, true);
  assert.deepEqual(discovery.result.supportedVersions, ["2026-07-28"]);
  for (const experimental of [capability, { experimental: { voxelStudioWorkflow: { version: runtime.version } } }, {}]) {
    const init = await client.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: experimental });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.deepEqual(init.result.capabilities, discovery.result.capabilities);
    assert.equal(init.result.instructions, discovery.result.instructions);
    assert.match(init.result.instructions, /run\.availableCommands.*Human approval/);
  }
  assert.equal((await rpc(base, "/mcp?workflow=1", client.token, "tools/list")).status, 404);
  assert.equal((await rpc(base, "/mcp/workflow", client.token, "tools/list")).status, 404);
  assert.equal((await fetch(base + "/mcp/workflow")).status, 404);
  assert.equal((await fetch(base + "/.well-known/oauth-protected-resource/mcp/workflow")).status, 404);
  const protocol = "2026-07-28";
  const wrongHeader = await post(base + "/mcp", { jsonrpc: "2.0", id: randomUUID(), method: "tools/call",
    params: { ...workflowCall("get"), _meta: { "io.modelcontextprotocol/protocolVersion": protocol } } }, {
    Authorization: "Bearer " + client.token, "MCP-Protocol-Version": protocol, "MCP-Method": "tools/call", "MCP-Name": "workflow.get",
  });
  assert.equal(wrongHeader.status, 400);
  assert.equal((await wrongHeader.json()).error.code, -32020);
  assert.equal(retired.length, 64);
  const evidence = [];
  for (const version of [false, true]) {
    const catalog = (await client.rpc("tools/list", {}, version)).result;
    assert.deepEqual(Object.keys(catalog), version ? ["tools", "ttlMs", "cacheScope", "resultType", "_meta"] : ["tools"]);
    const cached = catalog.tools;
    assert.deepEqual(cached, publishedTools);
    assert.deepEqual(cached.map(({ name }) => name), publicNames);
    assert.equal(cached.find(({ name }) => name === "scene_render").description,
      "direction(direction) | viewport(revision) | scene(revision + previewId? or candidateId). view.camera/pose/lighting. view.section {axis,value} keeps <= value. download:true + opId");
    const serialized = JSON.stringify(catalog);
    const bytes = Buffer.byteLength(serialized, "utf8");
    const sha256 = createHash("sha256").update(serialized).digest("hex");
    assert.equal(cached.length, 13);
    assert.ok(bytes <= 13_893);
    assert.deepEqual({ bytes, sha256 }, version ? modernToolsList : legacyToolsList);
    const discoveries = [["capabilities", "topic", "circulation"], ["capabilities", "topic", "shells"],
      ["example", "id", "standalone_plot"], ["example", "id", "lantern_pavilion"], ["example", "id", "canton_tower_loft"],
      ["example", "id", "switchback_stair"], ["example", "id", "staggered_tower_windows"],
      ["example", "id", "mirrored_arcade_ring"], ["example", "id", "masonry_glyph"], ["example", "id", "hip_roof_skylight"]];
    for (const [action, field, value] of discoveries) {
      const expanded = await describe(client, { domain: "program", action });
      assert.ok(expanded.inputSchema.properties[field].enum.includes(value));
      const call = { name: "domain_call", arguments: { domain: "program", action, args: { [field]: value } } };
      const reply = client.rpc("tools/call", call, version);
      const payload = action === "capabilities" ? readProgramCapabilities(call.arguments.args) : { marker: value };
      const forwarded = await client.dispatch(payload);
      assert.equal(forwarded.name, call.name);
      assert.deepEqual(forwarded.args, call.arguments);
      assert.deepEqual(Object.keys(forwarded), ["id", "name", "args"]);
      const { structuredContent, content } = (await reply).result;
      assert.deepEqual(structuredContent, payload);
      assert.deepEqual(JSON.parse(content[0].text), payload);
    }
    const rejects = [];
    for (const name of retired) {
      const response = await client.rpc("tools/call", { name }, version);
      assert.equal(response.error.code, -32602, name);
      rejects.push({ name, code: response.error.code });
    }
    const domains = (await client.rpc("tools/call", { name: "domain_describe" }, version)).result.structuredContent.items.map(item => item.domain);
    assert.deepEqual(domains, ["construction", "template", "program", "navigation", "materials", "project", "history", "inbox", "workflow"]);
    for (const domain of domains) assert.ok((await describe(client, { domain }, version)).items.length > 0, domain);
    const project = await describe(client, { domain: "project" }, version);
    assert.ok(project.nextCursor);
    assert.ok(project.items.every(item => !Object.hasOwn(item, "inputSchema")));
    const next = await describe(client, { domain: "project", cursor: project.nextCursor }, version);
    assert.deepEqual(project.items.map(item => item.action), ["list", "create", "select", "rename", "resize", "delete"]);
    assert.deepEqual(next.items.map(item => item.action), ["export", "upload_chunk", "preview_import"]);
    assert.equal(next.nextCursor, undefined);
    const resize = await describe(client, { domain: "project", action: "resize" }, version);
    assert.equal(resize.effect, "durable");
    assert.deepEqual(resize.inputSchema.required, ["size", "opId", "guards"]);
    assert.equal((await describe(client, { domain: "inbox", cursor: project.nextCursor }, version)).error.code, "invalid_cursor");
    const offLimits = await client.rpc("tools/call", { name: "domain_call", arguments: { domain: "construction", action: "scene_state", args: {} } }, version);
    assert.equal(offLimits.error.code, -32602);
    assert.equal(cached.some(item => item.name === "domain_call"), true);
    const routes = [];
    for (const leaf of Object.values(runtime.leaves)) {
      if (leaf.id === "domain_call" || leaf.id === "domain_describe") continue;
      const example = structuredClone(leaf.example);
      if (Object.hasOwn(example, "opId")) example.opId = randomUUID();
      const call = wireCall(leaf, example);
      const invalid = structuredClone(call);
      const args = leaf.exposure.kind === "domain" ? invalid.arguments.args : invalid.arguments;
      args.unexpected = true;
      assert.equal((await client.rpc("tools/call", invalid, version)).error.code, -32602, leaf.id);
      const reply = client.rpc("tools/call", call, version);
      const forwarded = await client.dispatch({ marker: leaf.id });
      assert.equal(forwarded.name, call.name);
      assert.deepEqual(forwarded.args, call.arguments);
      assert.deepEqual(Object.keys(forwarded), ["id", "name", "args"]);
      assert.ok((await reply).result);
      routes.push(leaf.id);
    }
    evidence.push({ path: "/mcp", protocol: version ? "2026-07-28" : "2025-11-25", bytes, sha256, names: publicNames, domains, routes, rejects });
  }
  console.log("E_MCP_PUBLIC_CONTRACT " + JSON.stringify(evidence));
});

test("scene_render dispatches the supported forms and gives actionable errors on both MCP envelopes", { timeout: 10_000 }, async t => {
  const base = await setup(t);
  const name = "scene_render";
  const scene = { source: "scene", revision: 12 };
  const viewport = { source: "viewport", revision: 12 };
  const candidateRepair = camera => ({ source: "scene", previewId: "preview-id", view: { camera } });
  const sourceMessage = "Choose a source (direction, scene, viewport).";
  const previewMessage = 'Use source: "scene" with revision, previewId and view.camera. Read scene_state for the revision.';
  const revisionMessage = "Read scene_state and supply its current revision.";
  const targets = [{ required: ["revision"] }, { required: ["candidateId"] }];
  const targetMessage = "Supply revision with optional previewId, or candidateId alone.";
  const viewMessage = "Use view.camera to choose a named view.";
  const widthMessage = "Use an integer from 640–2400.";
  const heightMessage = "Use an integer from 360–2400.";
  const sectionMessage = "Use {axis, value} with axis x, y or z and a nonnegative integer value, or {from, to} with {x, y, z} objects.";
  const downloadMessage = "Supply an opId for download: true.";
  const readMessage = "opId is only for download: true. Omit it for a read.";
  const box = { from: { x: 0, y: 0, z: 0 }, to: { x: 9, y: 7, z: 9 } };
  const cut = { axis: "x", value: 0 };
  const mixedSection = { ...cut, ...box };
  const sectionShapes = runtime.leaves.scene_custom.wire.inputSchema.properties.view.properties.section.oneOf;
  const problem = (fieldPath, keyword, expected, message) => ({ fieldPath, keyword, expected, message });
  const unexpected = fieldPath => problem(fieldPath, "additionalProperties", false, "Remove this property.");
  const missingOpId = problem("$.opId", "required", "opId", downloadMessage);
  const invalidDirection = problem("$.view.direction", "additionalProperties", false, viewMessage);
  const invalidWidth = problem("$.view.width", "minimum", 640, widthMessage);
  const invalidHeight = problem("$.view.height", "minimum", 360, heightMessage);
  const invalidSection = problem("$.view.section", "oneOf", sectionShapes, sectionMessage);
  const candidates = ["direction", "scene", "viewport"];
  const invalid = [
    [{ view: { direction: "front" } }, "$.source", "required", "source", sourceMessage, { source: "direction" }],
    ...["unknown", "Scene", 1, null, ["scene"], { value: "scene" }].map(source =>
      [{ source, revision: 12, direction: "front" }, "$.source", "enum", candidates, sourceMessage, { source: "direction" }]),
    ...["back", "isometric"].map(direction =>
      [{ source: "preview", previewId: "candidate", view: { direction } }, "$.source", "enum", candidates,
        sourceMessage + " " + previewMessage, candidateRepair(direction)]),
    ...["top", "isometric"].map(direction =>
      [{ source: "direction", previewId: "candidate", direction, download: true }, "$.previewId", "additionalProperties", false,
        previewMessage, candidateRepair(direction), [unexpected("$.download")]]),
    [{ source: "direction", previewId: "candidate" }, "$.previewId", "additionalProperties", false,
      previewMessage, candidateRepair("front"), [problem("$.direction", "required", "direction", "Supply this field.")]],
    [{ view: { direction: "top", width: 630 }, download: true, source: "scene" }, "$.revision", "oneOf", targets,
      targetMessage, { source: "scene", view: { camera: "top" } }, [missingOpId, invalidDirection, invalidWidth]],
    [{ ...scene, download: true, view: { direction: "back" } }, "$.opId", "required", "opId",
      downloadMessage, { source: "scene", view: { camera: "back" } }, [invalidDirection]],
    [{ source: "viewport", view: {}, download: true }, "$.revision", "required", "revision", revisionMessage,
      { source: "viewport" }, [missingOpId, unexpected("$.view")]],
    [{ ...scene, view: { width: 630, height: 359, direction: "back" }, direction: "front" }, "$.view.direction",
      "additionalProperties", false, viewMessage, { source: "scene", view: { camera: "back" } },
      [invalidWidth, invalidHeight, unexpected("$.direction")]],
    [{ ...scene, view: { direction: "isometric" } }, "$.view.direction", "additionalProperties", false,
      viewMessage, { source: "scene", view: { camera: "isometric" } }],
    [{ ...scene, "view.direction": "back" }, "$.view.direction", "additionalProperties", false,
      "Remove this property.", { source: "scene" }],
    [{ ...scene, "view.section": cut }, "$.view.section", "additionalProperties", false,
      "Remove this property.", { source: "scene" }],
    [{ ...scene, view: { height: 359, width: 630 } }, "$.view.width", "minimum", 640,
      widthMessage, { source: "scene", view: { width: 640 } }, [invalidHeight]],
    [{ ...scene, view: { width: 2401 } }, "$.view.width", "maximum", 2400,
      widthMessage, { source: "scene", view: { width: 640 } }],
    ...[[359, "minimum", 360], [2401, "maximum", 2400], [360.5, "type", "integer"]].map(([height, keyword, expected]) =>
      [{ ...scene, view: { height } }, "$.view.height", keyword, expected,
        heightMessage, { source: "scene", view: { height: 360 } }]),
    [{ ...scene, view: { camera: "orthographic" } }, "$.view.camera", "enum",
      ["perspective", "isometric", "front", "back", "left", "right", "top", "bottom"], "Choose one of the allowed values.", { source: "scene" }],
    ...[{ axis: "z" }, { ...box, from: [0, 0, 0] }, mixedSection].map(section =>
      [{ ...scene, view: { section } }, "$.view.section", "oneOf", sectionShapes, sectionMessage, { source: "scene", view: { section: cut } }]),
    [{ source: "scene", download: true, view: { direction: "isometric", section: mixedSection } }, "$.revision", "oneOf", targets,
      targetMessage, { source: "scene", view: { camera: "isometric", section: cut } }, [missingOpId, invalidDirection, invalidSection]],
    [{ ...scene, download: true, view: { section: mixedSection } }, "$.opId", "required", "opId",
      downloadMessage, { source: "scene", view: { section: cut } }, [invalidSection]],
    ...[scene, viewport].flatMap(args => [
      [{ ...args, download: true, extra: 1 }, "$.opId", "required", "opId", downloadMessage, { source: args.source }, [unexpected("$.extra")]],
      ...[{ opId: "key" }, { opId: "key", download: false }].map(extra =>
        [{ ...args, ...extra, extra: 1 }, "$.opId", "not", false, readMessage, { source: args.source }, [unexpected("$.extra")]]),
    ]),
    [{ ...scene, opId: "key", download: "true" }, "$.opId", "not", false, readMessage, { source: "scene" },
      [problem("$.download", "type", "boolean", "Expected boolean")]],
  ];
  const valid = [
    [{ source: "direction", direction: "isometric" }, { view: "isometric" }, { data: "/9j/", mimeType: "image/jpeg" }],
    [scene, { revision: 12 }],
    [{ ...scene, view: { camera: "isometric" } }, { revision: 12, camera: "isometric" }],
    [{ ...scene, previewId: "candidate", view: { camera: "isometric", section: cut } },
      { revision: 12, previewId: "candidate", camera: "isometric", section: cut }],
    [{ ...scene, view: { section: box, focus: box } }, { revision: 12, section: box, focus: box }],
    [viewport, { revision: 12 }],
    [{ ...scene, view: { section: { axis: "z", value: 7 } }, download: true, opId: "scene-download" },
      { revision: 12, section: { axis: "z", value: 7 }, downloaded: true }],
    [{ ...viewport, download: true, opId: "viewport-download" }, { revision: 12, downloaded: true }],
  ];
  const reverse = value => Object.fromEntries(Object.entries(value).reverse());
  for (const modern of [false, true]) {
    const client = await connect(base);
    for (const [args, fieldPath, keyword, expected, repairMessage, repair, remaining = []] of invalid) {
      const reordered = reverse(args);
      if (reordered.view) reordered.view = reverse(reordered.view);
      for (const input of [args, reordered]) {
        const response = await rpc(base, "/mcp", client.token, "tools/call", { name, arguments: input }, modern);
        assert.equal(response.status, 200);
        const { error, result } = await response.json();
        assert.equal(result, undefined);
        assert.equal(error.code, -32602, JSON.stringify(input));
        assert.equal(error.message, `Invalid Studio tool arguments: ${fieldPath} ${repairMessage}`);
        const { tool, errors, example, missingRequired, unexpectedProperties } = error.data;
        assert.equal(tool, name);
        const [headline, ...rest] = errors;
        assert.deepEqual(headline, problem(fieldPath, keyword, expected, repairMessage));
        const byPath = (a, b) => a.fieldPath.localeCompare(b.fieldPath);
        assert.deepEqual(rest.sort(byPath), [...remaining].sort(byPath));
        const fields = kind => [headline, ...remaining].filter(issue => issue.keyword === kind).map(issue => issue.fieldPath).sort();
        assert.deepEqual([...missingRequired].sort(), fields("required"));
        assert.deepEqual([...unexpectedProperties].sort(), fields("additionalProperties"));
        const resolved = resolveInvocation(name, example);
        assert.equal(resolved.error, undefined);
        assert.equal(resolved.leaf.effect, "read");
        for (const [key, value] of Object.entries(repair)) assert.deepEqual(example[key], value);
      }
    }
    const poll = await client.studio("poll");
    assert.equal(poll.status, 200);
    assert.equal((await poll.json()).call, undefined);
    for (const [args, metadata, image = { data: png, mimeType: "image/png" }] of valid) {
      const reply = client.rpc("tools/call", { name, arguments: args }, modern);
      const call = await client.dispatch({ ...metadata, image });
      assert.equal(call.name, name);
      assert.deepEqual(call.args, args);
      const { result } = await reply;
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.structuredContent, metadata);
      assert.deepEqual(result.content[0], { type: "image", ...image });
    }
  }
});

test("one MCP grant preserves workflow commands, image bindings and free previews", async t => {
    t.mock.timers.enable({ apis: ["Date"] });
    const base = await setup(t);
    const client = await connect(base);
    const discovery = await describe(client, { domain: "workflow" });
    assert.deepEqual(discovery.items.map(item => item.action), workflowActions);
    const createTool = await describe(client, { domain: "workflow", action: "create" });
    assert.equal(createTool.inputSchema.properties.preset, undefined);
    assert.deepEqual(createTool.inputSchema.required, ["opId", "guards"]);
    assert.deepEqual(createTool.inputSchema.properties.graph.properties.template.enum, [...firstClassWorkflowTemplates]);
    assert.equal((await client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "view", args: { runId: "run" } } })).error.code, -32602);
    const args = { runId: "run", candidateId: "candidate", viewId: "front" };
    const [image] = await Promise.all([
      client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "view", args: args } }),
      client.dispatch({ ...args, image: { data: png, mimeType: "image/png" }, view: { projection: "orthographic" } }),
    ]);
    assert.deepEqual(image.result.content[0], { type: "image", data: png, mimeType: "image/png" });
    assert.equal(image.result.content.length, 2);
    assert.equal(image.result.content[1].text.includes(png), false);
    assert.deepEqual(JSON.parse(image.result.content[1].text), image.result.structuredContent);
    const runGuards = { ...project, runId: "run", expectedRunVersion: 1, opId: "attach-op" };
    const attachment = { ...runGuards, image: { base64: png, facing: "left", sourceUrl: "https://example.test/reference.png" } };
    const attachTool = await describe(client, { domain: "workflow", action: "attach_reference" });
    assert.equal(attachTool.effect, "durable");
    assert.equal(validArguments("domain_call", workflowCall("attach_reference", { ...attachment, image: { ...attachment.image, facing: "+x" } }).arguments), false);
    assert.equal(validArguments("domain_call", workflowCall("attach_reference", { ...attachment, image: { ...attachment.image, base64: "x".repeat(2_796_205) } }).arguments), false);
    const [attached, attachCall] = await Promise.all([
      client.rpc("tools/call", workflowCall("attach_reference", attachment)),
      client.dispatch({ asset: { refId: "photo", facing: "left" }, revision: 1, runVersion: 2 }),
    ]);
    assert.deepEqual(attachCall.args, workflowCall("attach_reference", attachment).arguments);
    assert.equal(attached.result.structuredContent.runVersion, 2);

    const review = { review: { scopeId: "root", offset: 8, limit: 8, critic: true } };
    const [reviewPage, reviewCall] = await Promise.all([
      client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "get", args: review } }),
      client.dispatch({ review: { scopeId: "root", gate: "G2", total: 10, items: [], packetId: "packet" } }),
    ]);
    assert.deepEqual(reviewCall.args, workflowCall("get", review).arguments);
    assert.equal(reviewPage.result.structuredContent.review.packetId, "packet");

    const inspection = { assessment: { entry: [1, 1, 1], targets: [
      { id: "study", name: "Study", feet: [2, 1, 1] }, { id: "loft", name: "Loft", feet: [2, 4, 1] },
    ] } };
    const getAction = await describe(client, { domain: "workflow", action: "get" });
    assert.equal(getAction.effect, "read");
    const protocolPage = { runId: "run", runVersion: 12, fingerprint: "ab".repeat(32), offset: 16384 };
    const pageResult = { ...protocolPage, chunk: "用户复核", nextOffset: null };
    const [fragment, fragmentCall] = await Promise.all([
      client.rpc("tools/call", workflowCall("get", { protocolPage })), client.dispatch(pageResult),
    ]);
    assert.deepEqual(fragmentCall.args, workflowCall("get", { protocolPage }).arguments);
    assert.deepEqual(fragment.result.structuredContent, pageResult);
    for (const invalid of [{ ...inspection, ...review }, { ...inspection, layout: { nodeId: "plan.plot", collection: "guides" } },
      { ...inspection, protocolPage }, { protocolPage: { ...protocolPage, offset: -1 } },
      { assessment: { entry: [0, 0, 0], targets: [] } }, { assessment: { ...inspection.assessment, entry: [1, 1.5, 1] } }]) {
      assert.equal((await client.rpc("tools/call", workflowCall("get", invalid))).error.code, -32602);
    }
    const sceneResult = { status: "ready", revision: 5, report: { assessment: { source: "scene", reached: 1, total: 2 } } };
    const [scene, sceneCall] = await Promise.all([
      client.rpc("tools/call", workflowCall("get", inspection)), client.dispatch(sceneResult),
    ]);
    assert.deepEqual(sceneCall.args, workflowCall("get", inspection).arguments);
    assert.deepEqual(scene.result.structuredContent, sceneResult);

    const pair = { runId: "run", stage: "Check-2", kind: "pair", refId: "photo", packetId: "packet" };
    for (const invalid of [{ ...pair, stage: "G1" }, { ...pair, kind: "crop", checkId: "item" },
      { ...pair, candidateId: "legacy" }, { ...pair, camera: {} }, { ...pair, packetId: undefined, kind: "crop" }]) {
      const payload = JSON.parse(JSON.stringify(invalid));
      assert.equal(validArguments("domain_call", { domain: "workflow", action: "view", args: payload }), false);
    }
    const [comparison, comparisonCall] = await Promise.all([
      client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "view", args: pair } }),
      client.dispatch({ ...pair, panel: { width: 1, height: 1 }, image: { mimeType: "image/png", data: png } }),
    ]);
    assert.deepEqual(comparisonCall.args, workflowCall("view", pair).arguments);
    assert.equal(comparison.result.content[0].data, png);
    assert.equal(comparison.result.structuredContent.packetId, pair.packetId);
    const [unbound] = await Promise.all([
      client.rpc("tools/call", workflowCall("view", pair)),
      client.dispatch({ ...pair, packetId: "different-packet", image: { mimeType: "image/png", data: png } }),
    ]);
    assert.equal(unbound.result.structuredContent.error.code, "invalid_view");
    assert.ok(unbound.result.content.every(item => item.type === "text"));
    for (const preset of [...presets, "quick", "guided", "full"]) {
      assert.equal(validArguments("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), ...project, preset } }), false);
    }
    const active = { runId: "run", runVersion: 1, currentInstance: "plan.plot" };
    const create = { ...project, opId: "create" };
    const [created, forwardedCreate] = await Promise.all([
      client.rpc("tools/call", workflowCall("create", create)),
      client.dispatch({ run: active, status: "ready" }),
    ]);
    assert.deepEqual(forwardedCreate.args, workflowCall("create", create).arguments);
    assert.deepEqual(created.result.structuredContent.run, active);

    const step = { ...project, ...{ runId: "run", expectedRunVersion: 1, opId: "retry-op", nodeId: "plan.brief", action: "execute" },
      input: { plan: { brief: "Workshop", style: "brick", components: ["wall"], roles: ["@wall"] } } };
    const [result, forwarded] = await Promise.all([
      client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: step } }),
      client.dispatch({ run: { runId: "run", runVersion: 3, currentInstance: "palette.roles" }, status: "ready" }),
    ]);
    assert.deepEqual(forwarded.args, workflowCall("step", step).arguments);
    assert.equal(result.result.structuredContent.run.currentInstance, "palette.roles");

    const styleEdge = { from: "ref.style", to: "plan.brief", type: "STYLE_REFERENCE" };
    const instances = [{ id: "ref.style", typeId: "reference", config: { mode: "style" } },
      { id: "plan.brief", typeId: "brief", config: {} }];
    const graphRequest = { ...project, opId: "create-graph", graph: { instances, edges: [styleEdge] } };
    const [createdGraph, graphCall] = await Promise.all([
      client.rpc("tools/call", workflowCall("create", graphRequest)),
      client.dispatch({ run: { runId: "graph", runVersion: 1, currentInstance: "ref.style", connections: [styleEdge] } }),
    ]);
    assert.deepEqual(graphCall.args, workflowCall("create", graphRequest).arguments);
    assert.deepEqual(createdGraph.result.structuredContent.run.connections, [styleEdge]);
    for (const edge of [{ ...styleEdge, from: "R0" }, { ...styleEdge, type: "LAYOUT_FEEDBACK" }, { ...styleEdge, extra: 1 }]) {
      assert.equal(validArguments("domain_call", workflowCall("create", { ...create, graph: { instances, edges: [edge] } }).arguments), false);
    }
    const reference = { ...runGuards, nodeId: "ref.photo", action: "configure", opId: "reference", input: { operation: "reference" } };
    assert.equal(validArguments("domain_call", { domain: "workflow", action: "step", args: reference }), true);

    const rerun = { ...runGuards, opId: "stair-repair", nodeId: "review.shell", action: "rerun",
      input: { operation: "repair", rule: "stair_headroom" } };
    assert.equal(validArguments("domain_call", { domain: "workflow", action: "step", args: { opId: crypto.randomUUID(), ...rerun, input: { operation: "repair", checkId: "tower" } } }), true);
    for (const input of [{ operation: "repair" }, { ...rerun.input, checkId: "tower" },
      { ...rerun.input, partIds: ["tower"] }, { ...rerun.input, candidateId: "old-candidate" }, { ...rerun.input, rule: "other_rule" }]) {
      assert.equal((await client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: { opId: crypto.randomUUID(), ...rerun, input } } })).error.code, -32602);
    }
    assert.equal(validArguments("domain_call", { domain: "workflow", action: "step", args: { opId: crypto.randomUUID(), ...rerun, action: "configure" } }), false);
    const [repair, repairCall] = await Promise.all([
      client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: rerun } }),
      client.dispatch({ run: { runId: "run", runVersion: 4, currentInstance: "build.shell", nodes: { "build.shell": { stalePartIds: ["stair-cover"] } } },
        status: "ready" }),
    ]);
    assert.deepEqual(repairCall.args, workflowCall("step", rerun).arguments);
    assert.deepEqual(repair.result.structuredContent.run.nodes["build.shell"].stalePartIds, ["stair-cover"]);

    const { optional } = await describe(client, { domain: "program", action: "preview" });
    for (const field of ["macro", "guideId", "materials", "seed", "autoConnect", "allowOverwriteUnowned", "workflowTarget"]) {
      assert.ok(optional.includes(field), field);
    }
    const fixture = providerFixture.calls.find(row => row.leaf === "program.preview" && row.valid);
    const preview = { ...fixture.args.args, ...project, opId: "free-preview" };
    const previewCall = domainCall("program", "preview", preview);
    const staged = { opId: preview.opId, action: "program.preview", status: "staged", resultRef: "free-plot" };
    const compiling = client.rpc("tools/call", previewCall, true);
    const first = (await (await client.studio("poll")).json()).call;
    assert.deepEqual(first.args, previewCall.arguments);
    t.mock.timers.tick(3_001);
    const retry = (await (await client.studio("poll")).json()).call;
    assert.deepEqual(retry, first);
    assert.equal((await client.studio("result", { id: retry.id, result: { previewId: "free-plot", receipt: staged } })).status, 204);
    assert.deepEqual((await compiling).result.structuredContent.receipt, staged);

    const receipt = { ...staged, status: "expired" };
    const [lookup, query] = await Promise.all([
      client.rpc("tools/call", { name: "edit_receipt", arguments: { opId: preview.opId } }),
      client.dispatch(receipt),
    ]);
    assert.equal(query.name, "edit_receipt");
    assert.deepEqual(lookup.result.structuredContent, receipt);

    const lost = client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: step } });
    const poll = await (await client.studio("poll")).json();
    assert.equal(poll.call.name, "domain_call");
    await client.studio("close");
    const error = (await lost).result;
    assert.equal(error.isError, true);
    assert.equal(error.structuredContent.error.code, "result_unknown");
    assert.match(error.structuredContent.error.message, /same arguments with the same opId/);
    const conflicting = await client.rpc("tools/call", workflowCall("step", { ...step, opId: preview.opId }));
    assert.equal(conflicting.result.structuredContent.error.code, "op_id_conflict");
});

test("MCP preserves semantic template, explicit graph, typed contract and command payloads", async t => {
  const client = await connect(await setup(t));
  const forward = async (name, args, payload) => {
    const [result, call] = await Promise.all([
      client.rpc("tools/call", { name, arguments: args }), client.dispatch(payload),
    ]);
    assert.equal(call.name, name);
    assert.deepEqual(call.args, args);
    assert.deepEqual(result.result.structuredContent, payload);
  };
  for (const template of firstClassWorkflowTemplates) {
    const graph = createTemplateGraph(template);
    const [head] = graph.instances;
    const currentInstance = head.id;
    const action = head.typeId === "reference" ? "configure" : "execute";
    const operation = action === "configure" ? "reference" : undefined;
    const nodeContract = { nodeId: currentInstance, action, exampleInput: operation ? { operation } : {} };
    const availableCommands = [{ nodeId: currentInstance, action, ...(operation && { operation }) }];
    const run = { runId: template, runVersion: 1, currentInstance, instances: graph.instances,
      connections: graph.edges, availableCommands, nodeContract };
    for (const proposal of [{ template }, graph]) {
      await forward("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), ...project, graph: proposal } }, { run, status: "ready" });
    }
    await forward("domain_call", { domain: "workflow", action: "get", args: {  } }, { run, status: "ready" });
    await forward("domain_call", { domain: "workflow", action: "step", args: { ...project, runId: run.runId, expectedRunVersion: 1, opId: template, nodeId: currentInstance, action, input: nodeContract.exampleInput } }, { run, status: "ready" });
  }
  const { instances } = plannedWholeGraph();
  const layout = instances.find(instance => instance.typeId === "layout");
  await forward("domain_call", { domain: "workflow", action: "get", args: { layout: { nodeId: layout.id, collection: "guides" } } }, { items: [], nextOffset: null });
  const graph = createTemplateGraph("whole_build");
  for (const invalid of [{ ...graph, template: "whole_build" }, { ...graph, rootEnabled: false },
    { instances: graph.instances }, { template: "interior", edges: [] },
    { ...graph, instances: [{ ...graph.instances[0], id: "N3" }] }]) {
    assert.equal((await client.rpc("tools/call", { name: "domain_call",
      arguments: { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), ...project, graph: invalid } } })).error.code, -32602);
  }
});

test("compact workflow calls preserve their business envelope and raw format on both MCP wires", async t => {
  const base = await setup(t);
  const { guards } = project;
  const empty = { status: "ready", revision: 0, contextRevision: 0, guards, run: null };
  const step = { ...project, runId: "run", expectedRunVersion: 4, nodeId: "review.interior", action: "execute", compact: true };
  const compact = { ...empty, status: "awaiting_review", run: {
    runId: step.runId, runVersion: 6, graphFingerprint: "a".repeat(64), currentInstance: step.nodeId,
    currentNode: { id: step.nodeId, typeId: "review", config: {}, status: "awaiting_review", attempt: 1 },
    availableCommands: [{ nodeId: step.nodeId, action: "approve" }],
    nodeContract: { nodeId: step.nodeId, action: "execute", required: [], exampleInput: {} },
  }, review: { nodeId: step.nodeId, candidateId: "candidate", issues: [], issueCount: 0, viewIds: ["room"] },
  delta: { nodeId: step.nodeId, action: "execute", fromRunVersion: 4, toRunVersion: 6,
    changedNodes: [{ id: step.nodeId, status: "awaiting_review", attempt: 1 }] } };
  for (const modern of [false, true]) {
    const client = await connect(base);
    const get = await describe(client, { domain: "workflow", action: "get" }, modern);
    const discovery = await describe(client, { domain: "workflow", action: "step" }, modern);
    assert.equal(get.inputSchema.maxProperties, 1);
    assert.equal(get.inputSchema.properties.compact.type, "boolean");
    assert.equal(discovery.inputSchema.properties.compact.type, "boolean");
    assert.match(discovery.description, /compact: false/);
    const getRequest = workflowCall("get", { compact: true });
    const [emptyReply, read] = await Promise.all([
      client.rpc("tools/call", getRequest, modern),
      client.dispatch(empty),
    ]);
    assert.deepEqual(read.args, getRequest.arguments);
    assert.deepEqual(emptyReply.result.structuredContent, empty);
    for (const query of [{ projectionNodeId: "plan.plot" }, { review: { scopeId: "root" } },
      { layout: { nodeId: "plan.plot", collection: "guides" } }, { assessment: { entry: [1, 1, 1] } },
      { protocolPage: { runId: "run", runVersion: 4, fingerprint: "3".repeat(64), offset: 0 } }]) {
      for (const value of [true, false]) {
        const invalid = await client.rpc("tools/call", workflowCall("get", { ...query, compact: value }), modern);
        assert.equal(invalid.error.code, -32602);
      }
    }
    const deniedRequest = workflowCall("step", { ...step, opId: randomUUID(), input: { operation: "unknown" } });
    const declined = { ...compact, delta: undefined, run: { ...compact.run, runVersion: 4 },
      error: { code: "invalid_workflow_input", message: "Unknown workflow operation for this node and action.",
        details: { reason: "invalid_operation", path: "input.operation", nodeId: step.nodeId },
        recovery: { retryable: true, next: "correct_input", expectedRunVersion: 4, opId: "new" } } };
    delete declined.delta;
    const [refusal, declinedCall] = await Promise.all([
      client.rpc("tools/call", deniedRequest, modern), client.dispatch(declined),
    ]);
    assert.deepEqual(declinedCall.args, deniedRequest.arguments);
    assert.equal(refusal.result.isError, true);
    assert.deepEqual(refusal.result.structuredContent, declined);
    assert.deepEqual(JSON.parse(refusal.result.content[0].text), declined);
    assert.equal(refusal.result.structuredContent.receipt, undefined);
    const opId = randomUUID();
    const params = workflowCall("step", { ...step, opId });
    const result = { ...compact, status: "failed", inputError: { code: "invalid_workflow_input", message: "Invalid program",
      details: { reason: "compile_failed", stage: "program" },
      recovery: { retryable: true, next: "rerun_then_execute", expectedRunVersion: 6, opId: "new" } },
      receipt: { opId, action: "workflow.step", status: "committed" } };
    const [response, forwarded] = await Promise.all([
      rpc(base, "/mcp", client.token, "tools/call", params, modern),
      client.dispatch(result),
    ]);
    assert.deepEqual(forwarded.args, params.arguments);
    const body = await response.text();
    const { result: received } = JSON.parse(body);
    assert.equal(received.isError, undefined);
    assert.deepEqual(received.structuredContent, result);
    assert.deepEqual(JSON.parse(received.content[0].text), result);
    assert.ok(Buffer.byteLength(body, "utf8") > Buffer.byteLength(JSON.stringify(received.structuredContent), "utf8"));
    assert.equal((await client.studio("close")).status, 204);
    const replay = await client.rpc("tools/call", params, modern);
    assert.deepEqual(replay.result.structuredContent, { ...result, receipt: { ...result.receipt, replayed: true } });
    const collision = await client.rpc("tools/call", workflowCall("step", { ...step, opId, compact: false }), modern);
    assert.equal(collision.result.structuredContent.error.code, "op_id_conflict");
  }
});

test("invalid MCP arguments return precise fields, keywords and replayable schema examples", async t => {
  const connection = await connect(await setup(t));
  const capabilitiesCall = args => domainCall("program", "capabilities", args);
  const preview = (await describe(connection, { domain: "program", action: "preview" })).example.arguments.args;
  const previewCall = patch => domainCall("program", "preview", { ...preview, ...patch });
  const macro = { guides: [], storeys: [], front: "-z" };
  const step = { nodeId: "plan.brief", action: "execute", runId: "current", opId: "op",
    ...project, expectedRunVersion: 1 };
  const create = { ...project, opId: "create" };
  for (const [{ name, arguments: args }, path, keyword] of [
    [workflowCall("create", { ...create, preset: "standard" }), "$.args.preset", "additionalProperties"],
    [workflowCall("create", { ...create, graph: { template: "baseline", edges: [] } }), "$.args.graph.template", "enum"],
    [workflowCall("create", { ...create, graph: { edges: [] } }), "$.args.graph", "anyOf"],
    [workflowCall("create", { ...create, graph: { nodes: [], edges: [] } }), "$.args.graph.nodes", "additionalProperties"],
    [workflowCall("create", { ...create, graph: { rootEnabled: false, edges: [] } }), "$.args.graph.rootEnabled", "additionalProperties"],
    [{ name: "scene_read_blocks", arguments: {} }, "$.positions", "required"],
    [{ name: "scene_state", arguments: { extra: 1 } }, "$.extra", "additionalProperties"],
    [{ name: "scene_read_blocks", arguments: { positions: 1 } }, "$.positions", "type"],
    [{ name: "scene_read_blocks", arguments: { positions: [{ x: 0, y: false, z: 0 }] } }, "$.positions[0].y", "type"],
    [{ name: "domain_call", arguments: { domain: "navigation", action: "set_spawn", args: { ...create,
      spawn: { x: 0, y: 0, z: 0, facing: "bad" } } } }, "$.args.spawn.facing", "enum"],
    [workflowCall("get", { layout: { nodeId: "Plan.Plot", collection: "guides" } }), "$.args.layout.nodeId", "pattern"],
    [workflowCall("step", { ...step, nodeId: "a".repeat(65) }), "$.args.nodeId", "pattern"],
    [workflowCall("step", { ...step, input: { plan: { roles: ["Wall"] } } }), "$.args.input.plan.roles[0]", "pattern"],
    [workflowCall("step", { ...step, nodeId: "N1" }), "$.args.nodeId", "pattern"],
    [workflowCall("step", { ...step, caller: "user" }), "$.args.caller", "additionalProperties"],
    [capabilitiesCall({ topic: "roof" }), "$.args.topic", "enum"],
    [capabilitiesCall({ topic: "classic" }), "$.args.topic", "enum"],
    [capabilitiesCall({ topics: [] }), "$.args.topics", "minItems"],
    [capabilitiesCall({ topics: Array(5).fill("core") }), "$.args.topics", "maxItems"],
    [capabilitiesCall({ topics: ["core", null] }), "$.args.topics[1]", "type"],
    [capabilitiesCall({ topic: "core", topics: ["curves"] }), "$.args", "not"],
    ...["erebor", "pagoda"].map(id => [domainCall("program", "example", { id }), "$.args.id", "enum"]),
    ...["scene", "ownership", "approvals", "shellBaseline", "phase", "scope", "writeRange", "writeMask",
      "catalogHash", "blockCatalog", "nodeId", "partId", "caller", "engine", "replacePart"].map(field =>
      [previewCall({ [field]: true }), "$.args." + field, "additionalProperties"]),
    [previewCall({ seed: 2 ** 32 }), "$.args.seed", "maximum"],
    [previewCall({ autoConnect: 1 }), "$.args.autoConnect", "type"],
    [previewCall({ allowOverwriteUnowned: "true" }), "$.args.allowOverwriteUnowned", "type"],
    [previewCall({ materials: { stone: "minecraft:stone" } }), "$.args.materials.stone", "additionalProperties"],
    [previewCall({ materials: { "@wall": "stone" } }), "$.args.materials.@wall", "pattern"],
    [previewCall({ materials: Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["@role" + i, "minecraft:stone"])) }),
      "$.args.materials", "maxProperties"],
    [previewCall({ macro: { ...macro, ownership: [] }, guideId: "plot" }), "$.args.macro.ownership", "additionalProperties"],
    [previewCall({ guideId: "plot" }), "$.args", "anyOf"],
    [previewCall({ workflowTarget: { guideId: "shell" } }), "$.args.workflowTarget.partId", "required"],
    [previewCall({ workflowTarget: { partId: "exterior", guideId: "shell", nodeId: "build.shell" } }),
      "$.args.workflowTarget.nodeId", "additionalProperties"],
    [previewCall({ workflowTarget: { partId: "exterior", guideId: "a".repeat(257) } }),
      "$.args.workflowTarget.guideId", "maxLength"],
    [{ name: "domain_call", arguments: { domain: "template", action: "preview", args: { ...create,
      guards: { ...create.guards, selectionRevision: 0 }, position: { x: 0, y: 0, z: 0 },
      edit: { turns: 3 } } } }, "$.args.edit.turns", "enum"],
  ]) {
    const { error } = await connection.rpc("tools/call", { name, arguments: args });
    assert.equal(error.code, -32602);
    const { tool, errors, example, missingRequired, unexpectedProperties } = error.data;
    assert.equal(tool, name);
    const issue = errors.find(issue => issue.fieldPath === path && issue.keyword === keyword);
    assert.ok(issue?.message && Object.hasOwn(issue, "expected"), JSON.stringify(errors));
    if (path === "$.args.input.plan.roles[0]") assert.match(issue.message, /@wall/);
    assert.deepEqual(missingRequired, keyword === "required" ? [path] : []);
    assert.deepEqual(unexpectedProperties, keyword === "additionalProperties" ? [path] : []);
    assert.equal(validArguments(name, example), true);
  }
});

test("both MCP envelopes enforce exclusive scene targets and forward exact candidate IDs", async t => {
  const client = await connect(await setup(t));
  for (const modern of [false, true]) for (const name of ["scene_render", "scene_inspect"]) {
    for (const [target, accepted] of sceneTargets[name]) {
      const args = name === "scene_render" ? { source: "scene", ...target } : target;
      assert.equal(validArguments(name, args), accepted);
      const reply = client.rpc("tools/call", { name, arguments: args }, modern);
      if (!accepted) {
        const { error } = await reply;
        assert.equal(error.code, -32602);
        assert.ok(validArguments(name, error.data.example));
        if ("revision" in target && target.candidateId === undefined) {
          assert.equal(error.data.errors[0].fieldPath, "$.previewId");
          assert.equal(error.data.errors[0].keyword, target.previewId ? "maxLength" : "minLength");
        } else if (target.candidateId === undefined || target.previewId || "revision" in target) {
          assert.equal(error.data.errors[0].message, name === "scene_inspect"
            ? "Use {} for the current confirmed scene, or supply revision with optional previewId or candidateId alone."
            : "Supply revision with optional previewId, or candidateId alone.");
        } else {
          const keyword = typeof target.candidateId !== "string" ? "type" : target.candidateId ? "maxLength" : "minLength";
          assert.equal(error.data.errors[0].fieldPath, "$.candidateId");
          assert.equal(error.data.errors[0].keyword, keyword);
        }
        continue;
      }
      const metadata = { revision: 0, ...target };
      const image = { mimeType: "image/png", data: png };
      assert.deepEqual((await client.dispatch(name === "scene_render" ? { ...metadata, image } : metadata)).args, args);
      assert.deepEqual((await reply).result.structuredContent, metadata);
    }
  }
});

test("both MCP envelopes forward bounded workflow identity assertions and reject mixed queries", async t => {
  const client = await connect(await setup(t));
  const protocolPage = { runId: "active", runVersion: 1, fingerprint: "a".repeat(64), offset: 0 };
  const queries = [{ compact: true }, { protocolPage }, { projectionNodeId: "brief" },
    { layout: {} }, { review: {} }, { assessment: {} }, { unexpected: true }];
  for (const modern of [false, true]) {
    const current = { run: { runId: "active" }, revision: 3 };
    for (const [args, payload] of [[{}, current], [{ runId: "active" }, current],
      [{ runId: "x".repeat(256) }, { error: { code: "project_conflict", message: "Read the current workflow." } }]]) {
      const call = workflowCall("get", args);
      assert.ok(validArguments(call.name, call.arguments));
      const reply = client.rpc("tools/call", call, modern);
      assert.deepEqual((await client.dispatch(payload)).args, call.arguments);
      const { result } = await reply;
      assert.deepEqual(result.structuredContent, payload);
      assert.deepEqual(JSON.parse(result.content[0].text), payload);
      assert.equal(Boolean(result.isError), Object.hasOwn(payload, "error"));
    }
    for (const args of [{ runId: "" }, { runId: 3 }, { runId: "x".repeat(257) }, { id: "active" },
      ...queries.map(query => ({ runId: "active", ...query }))]) {
      const { error } = await client.rpc("tools/call", workflowCall("get", args), modern);
      assert.equal(error.code, -32602);
      assert.equal(error.data.action, "get");
    }
  }
});

test("both MCP envelopes enforce inspect route limits and preserve the target in route repairs", async t => {
  const client = await connect(await setup(t));
  const tool = args => ({ name: "scene_inspect", arguments: args });
  const route = { name: "Entry", from: { x: 0, y: 1, z: 0 }, to: { x: 1, y: 1, z: 0 } };
  const target = { candidateId: "active-candidate" };
  for (const modern of [false, true]) {
    const args = { ...target, routes: Array(16).fill(route) };
    const reply = client.rpc("tools/call", tool(args), modern);
    const payload = { ...target, revision: 1, routes: [] };
    assert.deepEqual((await client.dispatch(payload)).args, args);
    assert.deepEqual((await reply).result.structuredContent, payload);
    for (const [routes, path, keyword, expected] of [
      [Array(17).fill(route), "$.routes", "maxItems", 16],
      [[{ ...route, name: "x".repeat(81) }], "$.routes[0].name", "maxLength", 80],
      [[route, { ...route, from: [0, 1, 0] }], "$.routes[1].from", "type", "object"],
      [[{ ...route, to: { ...route.to, y: -1 } }], "$.routes[0].to.y", "minimum", 0],
    ]) {
      const { error } = await client.rpc("tools/call", tool({ ...target, routes }), modern);
      assert.equal(error.code, -32602);
      const [issue] = error.data.errors;
      assert.deepEqual([issue.fieldPath, issue.keyword, issue.expected], [path, keyword, expected]);
      assert.deepEqual(error.data.example, { ...target, routes: [route] });
    }
    const { error } = await client.rpc("tools/call", tool({ routes: [route] }), modern);
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data.example, { revision: 0, routes: [route] });
  }
});
