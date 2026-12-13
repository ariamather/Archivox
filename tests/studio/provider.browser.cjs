const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

let pageUrl;
const secret = "dummy-studio-provider-key";
const received = [];
let beginCancel;
const cancellationStarted = new Promise((resolve) => { beginCancel = resolve; });
let unblock;
const blockedResponseClosed = new Promise((resolve) => { unblock = resolve; });
const replacement = { fromBlockId: "minecraft:oak_stairs", toBlockId: "minecraft:dark_oak_stairs" };
const tool = { type: "function", function: { name: "edit_preview", arguments: JSON.stringify(replacement) } };

async function within(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 3500); })]);
  } finally { clearTimeout(timer); }
}

const server = createServer(async (request, response) => {
  if (request.url.startsWith("/blocked/")) {
    response.writeHead(204).end();
    return;
  }
  response.setHeader("Access-Control-Allow-Origin", pageUrl.origin);
  response.setHeader("Access-Control-Allow-Methods", "POST");
  response.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
  if (request.method === "OPTIONS") {
    response.writeHead(204).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  const prompt = JSON.parse(payload.messages[1].content);
  received.push({ path: request.url, headers: request.headers, body, payload, prompt });
  if (request.url === "/redirect/v1/chat/completions") {
    response.writeHead(307, { Location: "/must-not-follow" }).end();
    return;
  }
  if (prompt.task === "cancel") {
    response.on("close", unblock);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"choices":');
    beginCancel();
    return;
  }
  if (prompt.task === "auth") {
    response.writeHead(401).end("Server error echo " + secret);
    return;
  }
  if (prompt.task === "oversize") {
    response.writeHead(200).end(" ".repeat(135_000));
    return;
  }
  if (prompt.task.startsWith("batch-")) {
    const call = (name, id, args = {}) => ({ type: "function", id, function: { name, arguments: JSON.stringify(args) } });
    const guards = { projectId: "fixture", revision: 0, contextRevision: 0 };
    const write = (id, domain, action, args) => call("domain_call", id, { domain, action, args: { opId: id, guards, ...args } });
    const results = payload.messages.filter(message => message.role === "tool");
    const read = call("scene_state", "state"), context = call("scene_context", "context");
    let calls;
    if (prompt.task === "batch-denied") calls = [write("view", "construction", "set_view", { grid: true })];
    else if (prompt.task === "batch-denied-op") calls = [write("op", "construction", "preview_operations", {
      label: "Blocked", operations: [{ type: "set", from: { x: 0, y: 0, z: 0 }, block: "stone" }],
    })];
    else if (prompt.task === "batch-mixed") calls = [read, write("post", "inbox", "post", { text: "Blocked" })];
    else if (prompt.task === "batch-write") calls = [read, call("edit_preview", "write", {
      opId: "write", guards: { ...guards, selectionRevision: 0 }, edit: { kind: "material", ...replacement },
    })];
    else if (prompt.task === "batch-duplicate") calls = [read, { ...context, id: read.id }];
    else if (prompt.task === "batch-limit") calls = Array.from({ length: 7 }, (_, i) => call("scene_state", "c" + i));
    else if (prompt.task === "batch-cumulative" && !results.length) calls = [read, context, call("scene_state", "project")];
    else if (prompt.task === "batch-total") calls = Array.from({ length: results.length ? 2 : 5 }, (_, i) => call("scene_state", "c" + (i + results.length)));
    else if (prompt.task === "batch-reuse" && results.length) calls = [context];
    else if (!results.length) calls = [read, context];
    const message = calls ? { tool_calls: calls } : { content: "Done" };
    response.writeHead(200).end(JSON.stringify({ choices: [{ message }] }));
    return;
  }
  const message = prompt.task.startsWith("echo") ? { content: "服务返回 " + secret }
    : { tool_calls: prompt.task === "multiple" ? [tool, tool] : [tool] };
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
});

async function run() {
  const { startTestVite } = await import("../support/test-host.mjs");
  const vite = process.env.STUDIO_URL ? undefined : await startTestVite();
  pageUrl = new URL("/__provider-test__.html", process.env.STUDIO_URL || "http://127.0.0.1:" + vite.config.server.port);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  try {
    const context = await browser.newContext();
    await context.grantPermissions(["local-network-access"], { origin: pageUrl.origin });
    await context.route(pageUrl.href, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Provider tests</title>" }));
    const page = await context.newPage();
    await page.goto(pageUrl.href);
    const success = await page.evaluate(async ({ baseUrl, secret }) => {
      const provider = await import("/src/agentProvider.ts");
      const config = provider.normalizeProviderConfig(baseUrl + "/", "model-1");
      const selection = { blockCount: 5, materials: [{ blockId: "minecraft:oak_stairs", count: 5, nbt: "must never pass" }], project: "private" };
      const request = (task, suffix = "", signal = new AbortController().signal) => {
        const options = { ...config, baseUrl: suffix ? new URL(suffix + "/v1", baseUrl).href : config.baseUrl };
        return provider.requestProviderProposal(options, task, selection, signal);
      };
      Object.assign(window, { provider, request, config });
      await provider.setProviderCredential(baseUrl, secret);
      const proposal = await request("换屋顶的材料");
      const message = await request("echo " + secret);
      return { proposal, message, stored: await provider.providerCredentialStatus(baseUrl), counts: [localStorage.length, sessionStorage.length] };
    }, { baseUrl, secret });
    assert.deepEqual(success, {
      proposal: { kind: "replace-material", ...replacement }, message: { kind: "message", message: "服务返回 [已隐藏]" },
      stored: true, counts: [0, 0],
    });
    assert.equal(received[0].headers.authorization, "Bearer " + secret);
    assert.equal(received[0].path, "/v1/chat/completions");
    assert.deepEqual(received[0].prompt.selection, { blockCount: 5, materials: [{ blockId: "minecraft:oak_stairs", count: 5 }] });
    assert.match(received[0].payload.messages[0].content, /1\.20\.1/);
    assert.deepEqual(Object.keys(received[0].payload.tools[0].function.parameters.properties), ["fromBlockId", "toBlockId"]);
    assert(received.every(({ body }) => !body.includes(secret)));

    const batches = await page.evaluate(async () => {
      const observations = {};
      for (const task of ["batch-ok", "batch-bytes", "batch-cumulative", "batch-denied", "batch-denied-op", "batch-mixed", "batch-write", "batch-duplicate", "batch-reuse", "batch-limit", "batch-total"]) {
        const reads = [];
        const selection = task === "batch-write" ? { blockCount: 1, materials: [{ blockId: "minecraft:oak_stairs", count: 1 }] } : { blockCount: 0, materials: [] };
        const result = await window.provider.requestProviderProposal(window.config, task, selection,
          new AbortController().signal, { reviewOnly: task === "batch-denied", read: name => {
            reads.push(name);
            return task === "batch-cumulative" ? { large: "x".repeat(35 * 1024) } : task === "batch-bytes" ? { large: "x".repeat(52 * 1024) } : { name };
          } }).catch(error => ({ error: error.message }));
        observations[task] = { result, reads };
      }
      return observations;
    });
    assert.deepEqual(batches["batch-ok"].result, { kind: "message", message: "Done" });
    for (const [task, count] of Object.entries({ "batch-denied": 0, "batch-denied-op": 0, "batch-mixed": 0, "batch-write": 0, "batch-duplicate": 0,
      "batch-reuse": 2, "batch-limit": 0, "batch-total": 5 })) {
      assert.ok(batches[task].result.error, task);
      assert.equal(batches[task].reads.length, count, task);
    }
    const finalPayload = task => received.filter(item => item.prompt.task === task).at(-1).payload;
    const cumulative = finalPayload("batch-cumulative").messages.slice(-3).map(m => JSON.parse(m.content));
    assert.ok(cumulative[0].large && cumulative[1].large);
    assert.equal(cumulative[2].error.code, "result_too_large");
    const parallel = finalPayload("batch-ok");
    assert.deepEqual(parallel.messages.slice(-3).map(m => m.role), ["assistant", "tool", "tool"]);
    assert.deepEqual(parallel.messages.at(-3).tool_calls.map(c => c.id), ["state", "context"]);
    assert.deepEqual(parallel.messages.slice(-2).map(m => m.tool_call_id), ["state", "context"]);
    const preview = parallel.tools.find(t => t.function.name === "edit_preview")?.function.parameters;
    assert.ok(!(preview?.oneOf ?? [preview]).some(schema => schema?.properties.edit?.properties.kind?.const === "material"));
    assert.deepEqual(finalPayload("batch-bytes").messages.slice(-2).map(m => JSON.parse(m.content).error.code),
      ["result_too_large", "result_too_large"]);
    const failures = await page.evaluate(async () => {
      const message = (promise) => promise.then(() => "unexpected success", (error) => error.message);
      return Promise.all([
        message(window.request("auth")), message(window.request("multiple")), message(window.request("oversize")),
        message(window.request("cors", "/blocked")), message(window.request("redirect", "/redirect")),
      ]);
    });
    assert.match(failures[0], /拒绝访问/);
    assert.match(failures[1], /工作台协议/);
    assert.match(failures[2], /工作台协议/);
    assert.match(failures[3], /CORS/);
    assert.match(failures[4], /无法访问/);
    assert(failures.every((failure) => !failure.includes(secret)));
    assert(!received.some(({ path }) => path === "/must-not-follow"));
    assert(!received.find(({ path }) => path.startsWith("/redirect/")).headers.authorization);

    await page.evaluate(() => {
      window.cancelProvider = new AbortController();
      window.result = window.request("cancel", "", window.cancelProvider.signal).catch((error) => error.name);
    });
    await within(cancellationStarted, "Provider did not receive the request to cancel");
    assert.equal(await page.evaluate(() => { window.cancelProvider.abort(); return window.result; }), "AbortError");
    await within(blockedResponseClosed, "Canceled request remained open");
    assert.equal(await page.evaluate(async () => {
      await window.provider.clearProviderCredential(window.config.baseUrl);
      return window.provider.providerCredentialStatus(window.config.baseUrl);
    }), false);
    console.log("Chrome exercised direct CORS, scoped prompts, endpoint-bound credentials, reply validation, and real HTTP cancellation against a simulated provider.");
    const { writeVerifyMarker } = await import("../verify-marker.mjs");
    await writeVerifyMarker(undefined, undefined, "provider-browser");
  } finally {
    try { await browser.close(); }
    finally { await vite?.close(); }
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => server.close());
