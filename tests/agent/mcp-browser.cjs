const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const playwrightPath = process.env.PLAYWRIGHT_PATH ?? "playwright";
const { chromium } = require(playwrightPath);
const { expect } = require(`${playwrightPath}/test`);
let studioUrl = process.env.STUDIO_URL ?? "http://127.0.0.1:4175/";
let relay = process.env.VOXEL_MCP_BASE ?? "http://127.0.0.1:4189";
const modern = "2026-07-28";
const mcpPath = "/mcp";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const isPoll = url => url === relay + "/studio/poll";
const isClose = url => url === relay + "/studio/close";
const connected = page => page.getByText("已连接此工程", { exact: true });
const reconnecting = page => page.getByText("正在重新连接工作台中继…", { exact: true });

async function jsonPost(path, body, headers = {}, base = relay) {
  return fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function callRelay(token, name, args = {}, expectedError = false) {
  const method = "tools/call";
  const response = await jsonPost(mcpPath, {
    jsonrpc: "2.0", id: randomUUID(), method,
    params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": modern } },
  }, { Authorization: `Bearer ${token}`, "Mcp-Protocol-Version": modern, "Mcp-Method": method, "Mcp-Name": name });
  assert.equal(response.status, 200);
  const rpc = await response.json();
  assert.ok(rpc.result, JSON.stringify(rpc.error));
  assert.equal(Boolean(rpc.result.isError), expectedError, JSON.stringify(rpc.result.structuredContent));
  return rpc.result.structuredContent;
}

async function authorizeInBrowser(context, pairing, projectTitle = "云杉小屋 · 屋顶换材验收", base = relay, options = {}) {
  const callbackServer = createServer((_request, response) => response.end("Connected"));
  callbackServer.listen(0, "127.0.0.1");
  await once(callbackServer, "listening");
  let page;
  try {
    const redirect = `http://127.0.0.1:${callbackServer.address().port}/callback`;
    const registration = await jsonPost("/register", { client_name: "Archivox acceptance", redirect_uris: [redirect] }, {}, base);
    assert.equal(registration.status, 201);
    const { client_id } = await registration.json();
    const code_verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const state = randomUUID();
    const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", code_challenge,
      code_challenge_method: "S256", state, resource: base + mcpPath });
    page = await context.newPage();
    await page.goto(`${base}/authorize?${params}`);
    await page.getByLabel("配对码").fill(pairing);
    await button(page, "查看工程").click();
    await expect(page.getByText(projectTitle, { exact: true })).toBeVisible();
    await expect(page.getByText(/建筑工作流.*候选/)).toContainText("人工");
    const [callback] = await Promise.all([
      page.waitForURL(`${redirect}?**`).then(() => new URL(page.url())),
      button(page, "授权并返回客户端").click(),
    ]);
    assert.equal(callback.searchParams.get("state"), state);
    assert.equal(callback.searchParams.get("iss"), base);
    const response = await fetch(base + "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, redirect_uri: redirect, code: callback.searchParams.get("code"),
        grant_type: "authorization_code", code_verifier, resource: base + mcpPath }),
    });
    assert.equal(response.status, 200);
    const grant = await response.json();
    if (options.expectedGrantSeconds !== undefined) assert.equal(grant.expires_in, options.expectedGrantSeconds);
    return grant.access_token;
  } finally {
    callbackServer.close();
    await page?.close();
  }
}

async function openFixture(studio, fixture) {
  await studio.goto(studioUrl);
  await expect(studio.locator(".save-status")).toHaveText("已存于本机");
  await studio.locator('input[type=file][accept*=".voxelproj"]').setInputFiles(fixture);
  await button(studio, "作为独立副本打开").click();
  await expect(studio.getByRole("heading", { name: "云杉小屋 · 屋顶换材验收" })).toBeVisible();
}

async function beginPairing(studio) {
  const [registration] = await Promise.all([
    studio.waitForResponse(response => response.url() === relay + "/studio/connect" && response.status() === 201),
    button(studio, "改用 OAuth 配对码").click(),
  ]);
  const pairing = studio.getByLabel("配对码", { exact: true });
  const data = await registration.json();
  assert.match(data.code, /^[0-9A-F]{5}-[0-9A-F]{5}$/);
  await expect.poll(async () => (await pairing.textContent()) === data.code).toBe(true);
  return { ...data, lease: registration.request().postDataJSON().lease };
}

function monitorRelay(studio) {
  const requests = { polls: 0, closes: 0 };
  studio.on("request", request => {
    if (isPoll(request.url())) requests.polls++;
    if (isClose(request.url())) requests.closes++;
  });
  return requests;
}

async function verifyPollRecovery(studio, call, projectId, requests) {
  // The fourth failure reaches the real fetch timeout before a successful server poll.
  const failures = ["network", 503, 409, "timeout", 502];
  const pollPattern = relay + "/studio/poll";
  const fault = async route => {
    const failure = failures.shift();
    if (failure === "network") return route.abort("connectionreset");
    if (failure === "timeout") {
      await studio.waitForEvent("requestfailed", { predicate: request => request === route.request(), timeout: 16_000 });
      return route.abort().catch(() => {});
    }
    if (failure) return route.fulfill({ status: failure, json: { error: failure === 409 ? "poll_in_progress" : "unavailable" } });
    return route.continue();
  };
  await studio.route(pollPattern, fault);
  try {
    await expect(reconnecting(studio)).toBeVisible({ timeout: 12_000 });
    await expect(button(studio, "断开连接")).toBeVisible();
    await studio.waitForResponse(response => isPoll(response.url()) && response.status() === 502, { timeout: 40_000 });
    // Exercise a visibility notification while the loop is in its five-second backoff.
    await delay(150);
    await Promise.all([
      studio.waitForRequest(request => isPoll(request.url()), { timeout: 2_000 }),
      studio.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    ]);
    await expect(connected(studio)).toBeVisible({ timeout: 12_000 });
    assert.deepEqual(failures, []);
    assert.equal(requests.closes, 0);
    assert.equal((await call("scene_state")).projectId, projectId);
  } finally {
    await studio.unroute(pollPattern, fault);
  }
}

async function holdPollReply(studio, opId) {
  await studio.evaluate(opId => {
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      const reply = await json.call(this);
      if (this.url && new URL(this.url).pathname === "/studio/poll" &&
          (opId ? reply.call?.args?.args?.opId === opId : reply.status === "connected")) {
        Response.prototype.json = json;
        await new Promise(release => { window.heldPoll = { reply, release }; });
      }
      return reply;
    };
  }, opId);
}

async function heldPollReply(studio) {
  const read = () => studio.evaluate(() => window.heldPoll?.reply ?? null);
  await expect.poll(read, { timeout: 12_000 }).not.toBeNull();
  return read();
}

async function verifyPausedWrite(studio, token, project, requests) {
  const call = (name, args, expectedError) => callRelay(token, name, args, expectedError);
  const listProjects = () => call("domain_call", { domain: "project", action: "list", args: {} });
  const target = (await listProjects()).projects.find(item => item.id !== project.projectId);
  assert.ok(target, "The isolated fixture must have a second project to delete.");
  const opId = randomUUID();
  await holdPollReply(studio, opId);
  // project.delete has a two-minute call deadline and requires confirmation before writing.
  const deleting = call("domain_call", { domain: "project", action: "delete", args: {
    opId, guards: project.guards, id: target.id, name: target.name,
  } }, true);
  void deleting.catch(() => {});
  const { startBy } = await heldPollReply(studio);
  assert.ok(startBy > Date.now());
  const cdp = await studio.context().newCDPSession(studio);
  await cdp.send("Debugger.enable");
  const paused = once(cdp, "Debugger.paused");
  const evaluate = cdp.send("Runtime.evaluate", { expression: "debugger;" });
  await paused;
  try {
    const polls = requests.polls;
    await delay(36_000);
    assert.ok(Date.now() >= startBy);
    assert.equal(requests.polls, polls);
    assert.equal(requests.closes, 0);
    assert.equal((await call("scene_state", {}, true)).error.code, "studio_unavailable");
    assert.equal((await deleting).error.code, "result_unknown");
  } finally {
    await cdp.send("Debugger.resume");
    await evaluate;
    await cdp.detach();
  }
  let confirmations = 0;
  const rejectDelete = dialog => { confirmations++; void dialog.dismiss(); };
  studio.on("dialog", rejectDelete);
  await studio.evaluate(() => window.heldPoll.release());
  // Wait for a poll that actually reached the relay after the renderer resumed.
  await studio.waitForResponse(response => isPoll(response.url()) && response.status() === 200, { timeout: 12_000 });
  const scene = await call("scene_state");
  assert.equal(scene.projectId, project.projectId);
  assert.equal(scene.generation, project.generation);
  assert.ok((await listProjects()).projects.some(item => item.id === target.id));
  assert.equal(confirmations, 0, "The expired write must not open a deletion confirmation after the renderer resumes.");
  studio.off("dialog", rejectDelete);
  assert.equal(requests.closes, 0);
}

async function disconnectDuringBackoff(studio, requests) {
  let failures = 0;
  await studio.route(relay + "/studio/poll", route => {
    failures++;
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await expect(reconnecting(studio)).toBeVisible({ timeout: 12_000 });
  await expect.poll(() => failures).toBeGreaterThanOrEqual(3);
  await Promise.all([
    studio.waitForResponse(response => isClose(response.url()) && response.status() === 204),
    button(studio, "断开连接").click(),
  ]);
  const polls = requests.polls;
  await studio.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await delay(5_100);
  assert.equal(requests.polls, polls);
  assert.equal(requests.closes, 1);
  await expect(button(studio, "改用 OAuth 配对码")).toBeVisible();
}

async function verifyExpiryRace(browser, fixture) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const studio = await context.newPage();
  const wallTime = Date.now;
  let grantLease;
  try {
    await studio.clock.install();
    const requests = monitorRelay(studio);
    await openFixture(studio, fixture);
    const registration = await beginPairing(studio);
    grantLease = registration.lease;
    await holdPollReply(studio);
    const token = await authorizeInBrowser(context, registration.code);
    const grant = await heldPollReply(studio);
    const advanceTo = async deadline => {
      const jump = deadline - Date.now() + 100;
      assert.ok(jump > 0);
      await studio.clock.fastForward(jump);
      const offset = await studio.evaluate(() => Date.now()) - wallTime();
      Date.now = () => wallTime() + offset;
    };
    // The real grant exists, but Studio has not observed it when its code timer fires.
    await advanceTo(registration.expiresAt);
    await expect(button(studio, "断开连接")).toBeVisible();
    assert.equal(requests.closes, 0);
    await Promise.all([
      studio.waitForResponse(response => isPoll(response.url()) && response.status() === 200),
      studio.evaluate(() => window.heldPoll.release()),
    ]);
    await expect(connected(studio)).toBeVisible();
    assert.equal((await callRelay(token, "scene_state")).blockCount, 306);
    await advanceTo(grant.expiresAt);
    await expect(studio.getByText(/连接授权已到期/)).toBeVisible();
    await expect(button(studio, "改用 OAuth 配对码")).toBeVisible();

    Date.now = wallTime;
    await studio.clock.setSystemTime(wallTime());
    const { lease } = await beginPairing(studio);
    const origin = new URL(studioUrl).origin;
    const [, closed] = await Promise.all([
      studio.waitForResponse(response => isPoll(response.url()) && response.status() === 410),
      jsonPost("/studio/close", { lease }, { Origin: origin }),
    ]);
    assert.equal(closed.status, 204);
    await expect(studio.getByText(/工作台配对已结束/)).toBeVisible();
    assert.equal(requests.closes, 0);
  } finally {
    Date.now = wallTime;
    await context.close();
    if (grantLease) await jsonPost("/studio/close", { lease: grantLease }, { Origin: new URL(studioUrl).origin }).catch(() => {});
  }
}

async function verifyChimneySwap(studio, call) {
  const { toolLeaf } = await import("../../apps/relay/catalog.mjs");
  const edit = toolLeaf("edit_material").example.edit;
  const stone = "minecraft:stone", bricks = "minecraft:bricks";
  assert.deepEqual(edit, { kind: "material", fromBlockId: stone, toBlockId: bricks });
  const positions = Array.from({ length: 5 }, (_, i) => ({ x: 12, y: i + 4, z: 6 }));
  const read = () => call("scene_read_blocks", { positions });
  const before = await read();
  assert.deepEqual(before.blocks.map(({ state }) => state), positions.map(() => bricks));
  const stage = await call("edit_preview", { opId: "chimney-stone-stage", guards: before.guards,
    edit: { kind: "material", fromBlockId: bricks, toBlockId: stone } });
  assert.equal(stage.diff.changed, 5);
  assert.equal(stage.diff.skipped.total, 0);
  assert.deepEqual(await read(), before);

  const { receipt } = await call("edit_commit", { opId: "chimney-stone-commit", previewId: stage.previewId });
  assert.equal(receipt.changed, 5);
  assert.equal(receipt.before, before.guards.revision);
  assert.equal(receipt.after, receipt.before + 1);
  assert.equal(receipt.replayed, false);
  const applied = await read();
  assert.equal(applied.guards.revision, receipt.after);
  assert.deepEqual(applied.blocks.map(({ state }) => state), positions.map(() => stone));

  const preview = await call("edit_preview", { opId: "chimney-bricks-stage", guards: applied.guards, edit });
  assert.equal(preview.diff.changed, 5);
  assert.equal(preview.diff.skipped.total, 0);
  assert.deepEqual(preview.diff.examples.changed.toSorted((a, b) => a.position.y - b.position.y),
    positions.map(position => ({ position, before: stone, after: bricks })));
  const discarded = await call("edit_discard", { opId: "chimney-bricks-discard", previewId: preview.previewId });
  assert.equal(discarded.status, "discarded");
  assert.deepEqual(await read(), applied);

  await button(studio, "撤销").click();
  await expect(studio.locator(".save-status")).toHaveText("已存于本机");
  assert.deepEqual((await read()).blocks, before.blocks);
}

async function main() {
  const temporary = await mkdtemp(join(tmpdir(), "voxel-mcp-browser-"));
  let browser, external, isolated;
  try {
    if (process.env.VOXEL_STUDIO_BUILD || (!process.env.STUDIO_URL && !process.env.VOXEL_MCP_BASE)) {
      const { startTestRelay } = await import("../support/test-host.mjs");
      const { readStudioBuild } = await import("../../apps/web/server.mjs");
      const build = process.env.VOXEL_STUDIO_BUILD ?? join(temporary, "build");
      if (!process.env.VOXEL_STUDIO_BUILD) {
        const studioRoot = join(__dirname, "../../apps/studio");
        const vite = join(dirname(require.resolve("vite/package.json", { paths: [studioRoot] })), "bin", "vite.js");
        execFileSync(process.execPath, [vite, "build", "--outDir", build, "--emptyOutDir"], { cwd: studioRoot, stdio: "inherit" });
      }
      isolated = await startTestRelay({ serveUi: await readStudioBuild(build) });
      studioUrl = relay = isolated.base;
    }
    const fixture = process.env.VOXEL_PROJECT_FIXTURE ?? join(temporary, "roof-check.voxelproj");
    if (!process.env.VOXEL_PROJECT_FIXTURE) {
      execFileSync(process.execPath, [join(__dirname, "make-roof-fixture.mjs"), fixture]);
    }
    const args = ["--enable-unsafe-swiftshader"];
    if (process.env.VOXEL_TEST_CERT_SPKI) args.push("--ignore-certificate-errors-spki-list=" + process.env.VOXEL_TEST_CERT_SPKI);
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const studio = await context.newPage();
    const requests = monitorRelay(studio);
    await openFixture(studio, fixture);
    const { code } = await beginPairing(studio);
    const token = await authorizeInBrowser(context, code, undefined, relay, {
      expectedGrantSeconds: isolated ? 4 * 60 * 60 : undefined,
    });
    await expect(connected(studio)).toBeVisible();

    if(process.env.VOXEL_MCP_CLIENT) external=await (await import("./cli-client.mjs")).openCliClient(process.env.VOXEL_MCP_CLIENT, relay, token);
    async function call(name, args = {}, expectedError = false) {
      return external ? external.call(name, args, expectedError) : callRelay(token, name, args, expectedError);
    }

    const project = await call("scene_state");
    await verifyPollRecovery(studio, call, project.projectId, requests);
    await verifyPausedWrite(studio, token, project, requests);
    const surface = studio.locator(".build-viewport canvas:visible").first();
    await expect(surface).toBeVisible();
    const beforeView = await surface.screenshot();
    const images = [];
    for (const view of ["front", "top"]) {
      const reply = await jsonPost(mcpPath, {jsonrpc:"2.0", id:1, method:"tools/call",
        params:{name:"scene_render",arguments:{source:"direction",direction:view}}}, { Authorization:"Bearer " + token, "MCP-Protocol-Version":"2025-11-25" });
      const { result } = await reply.json();
      assert.ok(!result.isError, result.content?.[0]?.text);
      const frame = result.content.find(entry => entry.type === "image");
      assert.equal(frame.mimeType, "image/jpeg");
      assert.equal(result.structuredContent.generation, project.generation);
      assert.equal(result.structuredContent.view, view);
      const size = await studio.evaluate(async data => {
        const bitmap = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
        const result = [bitmap.width, bitmap.height];
        bitmap.close();
        return result;
      }, frame.data);
      assert.deepEqual(size, [result.structuredContent.width, result.structuredContent.height]);
      assert.ok(!JSON.stringify(result.structuredContent).includes(frame.data));
      images.push(frame.data);
    }
    assert.notEqual(images[0],images[1]);
    if (external) {
      const clientView = await call("scene_render", { source: "direction", direction: "front" });
      assert.equal(clientView.view, "front");
      assert.equal(clientView.generation, project.generation);
    }
    assert.deepEqual(await surface.screenshot(), beforeView, "Capturing named views must preserve the user's camera.");
    assert.deepEqual(project.dimensions, { width: 19, height: 12, length: 17 });
    assert.equal(project.selection, null);
    assert.equal(project.blockCount, 306);
    assert.equal(project.materialBlocksScanned, project.blockCount);
    assert.equal(project.parts[0].name, "双坡屋顶");
    const stair = { x: 4, y: 4, z: 3 };
    const air = { x: 4, y: 5, z: 3 };
    assert.equal((await call("scene_read_blocks", { positions: [stair] }, true)).error.code, "no_selection");
    await button(studio, "双坡屋顶").click();
    const selection = await call("scene_selection");
    assert.deepEqual(selection.range, { min: { x: 4, y: 4, z: 3 }, max: { x: 14, y: 9, z: 13 } });
    assert.equal(selection.blockCount, 125);
    const inspected = await call("scene_read_blocks", { positions: [stair, air] });
    assert.deepEqual(inspected, {
      projectId: selection.projectId, generation: selection.generation, selectionRevision: selection.selectionRevision,
      guards: selection.guards,
      blocks: [{ position: stair, state: "minecraft:spruce_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]",
        blockId: "minecraft:spruce_stairs", properties: { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" },
        hasBlockEntity: false },
      { position: air, state: "minecraft:air", blockId: "minecraft:air", properties: {}, hasBlockEntity: false }],
    });
    const rejected = await call("scene_read_blocks", { positions: [stair, { x: 5, y: 0, z: 4 }] }, true);
    assert.equal(rejected.error.code, "position_outside_selection");
    const preview = await call("edit_preview", { opId: "roof-material-stage", guards: selection.guards, edit: {
      kind: "material", fromBlockId: "minecraft:spruce_stairs", toBlockId: "minecraft:dark_oak_stairs",
    } });
    const { diff } = preview;
    const commit = { opId: "roof-material-commit", previewId: preview.previewId };
    assert.equal(diff.changed, 109);
    assert.equal(diff.inRange, 125);
    for (const block of diff.examples.changed) {
      assert.equal(block.after, block.before.replace("minecraft:spruce_stairs", "minecraft:dark_oak_stairs"));
    }
    await expect(studio.getByRole("article", { name: "换材预览" })).toContainText("改动 109 格");
    const applied = await call("edit_commit", commit);
    assert.deepEqual(Object.keys(applied).sort(), ["receipt"]);
    assert.equal(applied.receipt.changed, 109);
    assert.equal(applied.receipt.after, applied.receipt.before + 1);
    assert.equal(applied.receipt.replayed, false);
    await expect(studio.locator(".agent-receipt")).toContainText("已应用 109 格");
    const replay = await call("edit_commit", commit);
    assert.deepEqual(replay, { receipt: { ...applied.receipt, replayed: true } });

    await button(studio, "材料").click();
    const countDark = studio.locator('.material-section li[title="minecraft:dark_oak_stairs"] b');
    const countSpruce = studio.locator('.material-section li[title="minecraft:spruce_stairs"] b');
    await expect(countDark).toHaveText("109");
    await expect(countSpruce).toHaveCount(0);
    await button(studio, "撤销").click();
    await expect(countSpruce).toHaveText("109");
    await expect(countDark).toHaveCount(0);
    await expect(studio.locator(".save-status")).toHaveText("已存于本机");
    const retrieved = await call("edit_receipt", { opId: commit.opId });
    assert.deepEqual(retrieved, applied.receipt);

    await verifyChimneySwap(studio, call);

    const buildSelection = await call("scene_selection");
    const wall = [];
    for (let x = 7; x <= 9; x++) {
      for (let y = 5; y <= 7; y++) {
        const window = x === 8 && y === 6;
        wall.push({ position: { x, y, z: 5 }, state: window ? "minecraft:glass" : "minecraft:stone_bricks" });
      }
    }
    const roofTile = { x: 6, y: 6, z: 5 };
    const empty = { x: 6, y: 7, z: 5 };
    const edits = [...wall, { position: roofTile, state: null }, { position: empty, state: null }];
    const positions = edits.map(({ position }) => position);
    const beforeWall = (await call("scene_read_blocks", { positions })).blocks;
    const buildBinding = { opId: "roof-wall-stage", guards: buildSelection.guards };
    const makeEdit = edits => ({ kind: "cells", edits });
    const rejectedBatch = await call("edit_preview", { ...buildBinding,
      edit: makeEdit([...edits, { position: { x: 5, y: 0, z: 4 }, state: null }]) }, true);
    assert.equal(rejectedBatch.error.code, "range-outside-selection");
    const staleBatch = await call("edit_preview", { ...buildBinding,
      guards: { ...buildBinding.guards, selectionRevision: buildBinding.guards.selectionRevision + 1 }, edit: makeEdit(edits) }, true);
    assert.equal(staleBatch.error.code, "stale_guards");
    const staged = await call("edit_preview", { ...buildBinding, edit: makeEdit(edits) });
    const stats = staged.diff;
    assert.equal(stats.kind, "build");
    assert.deepEqual([stats.changed, stats.placed, stats.replaced, stats.erased, stats.unchanged], [10, 8, 1, 1, 1]);
    const buildCommit = { opId: "roof-wall-commit", previewId: staged.previewId };
    await expect(studio.getByRole("article", { name: "建造改动预览" })).toContainText("改动 10 格");
    assert.deepEqual((await call("scene_read_blocks", { positions })).blocks, beforeWall);
    const buildApplied = await call("edit_commit", buildCommit);
    assert.deepEqual(Object.keys(buildApplied).sort(), ["receipt"]);
    assert.equal(buildApplied.receipt.replayed, false);
    assert.equal(buildApplied.receipt.after, buildApplied.receipt.before + 1);
    assert.equal(buildApplied.receipt.changed, stats.changed);
    const afterWall = (await call("scene_read_blocks", { positions })).blocks;
    assert.deepEqual(afterWall.map(({ state }) => state), edits.map(({ state }) => state ?? "minecraft:air"));
    assert.deepEqual(await call("edit_commit", buildCommit), { receipt: { ...buildApplied.receipt, replayed: true } });
    await button(studio, "撤销").click();
    await expect(studio.locator(".save-status")).toHaveText("已存于本机");
    assert.deepEqual((await call("scene_read_blocks", { positions })).blocks, beforeWall);
    const buildReceipt = buildApplied.receipt;
    assert.deepEqual(await call("edit_receipt", { opId: buildCommit.opId }), buildReceipt);

    await disconnectDuringBackoff(studio, requests);
    assert.deepEqual(await call("edit_receipt", { opId: commit.opId }), retrieved);
    assert.deepEqual(await call("edit_receipt", { opId: buildCommit.opId }), buildReceipt);
    assert.equal((await call("scene_selection", {}, true)).error.code, "window_closed");
    if (isolated) {
      await verifyExpiryRace(browser, fixture);
      await (await import("./mcp-direct.browser.mjs")).verifyDirectGrants(browser, relay);
    }
    await (await import("../verify-marker.mjs")).writeVerifyMarker("file://" + __filename, undefined, "agent-mcp-browser");
    console.log(`Chrome ${browser.version()} OAuth/MCP: edits and receipts, poll recovery, renderer pause and expired write, and backoff disconnect passed.`);
    if (isolated) console.log("Pairing and grant deadlines passed with synchronized Studio and relay clocks.");
  } finally {
    await external?.close();
    await browser?.close();
    if (isolated) await (await import("../support/test-host.mjs")).closeTestRelay(isolated);
    await rm(temporary, { recursive: true, force: true });
  }
}

module.exports = { authorizeInBrowser, jsonPost };

if (require.main === module) main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
