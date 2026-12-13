import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authorizeInBrowser, jsonPost } from "./mcp-browser.cjs";
import {
  authorizeDirectWorkspace, authorizeWorkspace, button, captureTestClipboard, copiedDirectToken, directGrantButton,
  expect, exportSnapshot, oauthGrantButton, requestDirectGrant, saved, workspaceClient,
} from "./browser-harness.mjs";

const fourHours = { expectedGrantSeconds: 4 * 60 * 60 };
const fallbackCopy = page => button(page, "复制直连提示语");
const disconnect = page => button(page, "断开连接").click();
const titleOf = page => page.locator(".project-title");
const heading = (page, name) => expect(titleOf(page)).toHaveText(name);
const pairCode = page => page.getByLabel("配对码", { exact: true });
const status = page => page.getByText("已连接此工程", { exact: true });
const larger = { width: 44, height: 24, length: 36 };

function mcp(base, token, method, params) {
  return jsonPost("/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params }, {
    ...(token && { Authorization: "Bearer " + token }),
    "Mcp-Protocol-Version": "2025-11-25",
  }, base);
}

async function assertRevoked(base, token, opId) {
  for (const [method, params] of [
    ["ping"],
    ["tools/list"],
    ["tools/call", { name: "edit_receipt", arguments: { opId } }],
  ]) {
    const response = await mcp(base, token, method, params);
    assert.equal(response.status, 401, method);
    assert.equal(response.headers.get("www-authenticate")?.startsWith("Bearer"), true);
    assert.equal((await response.text()).includes(token), false);
  }
}

async function assertStudioHasNoBearer(page, token) {
  assert.equal(await page.evaluate(secret => [
    location.href, document.documentElement.outerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage),
    ...Array.from(document.querySelectorAll("input, textarea"), field => field.value),
  ].some(value => value.includes(secret)), token), false, "Studio must remove the bearer from visible and persisted state");
}

async function switchManually(page, title) {
  await button(page, "工程库").click();
  await page.getByRole("dialog", { name: "本机工程" }).getByRole("button", { name: new RegExp("^" + title) }).click();
  await heading(page, title);
  await saved(page);
}

async function openStudio(context, base) {
  const page = await context.newPage();
  await page.goto(base);
  await saved(page);
  return page;
}

function monitorStudio(page, base) {
  const events = [];
  page.on("request", request => {
    if (request.url().startsWith(base + "/studio/")) events.push(new URL(request.url()).pathname);
  });
  return events;
}

async function confirmClose(page, base, action) {
  await Promise.all([
    page.waitForResponse(response => response.url() === base + "/studio/close" && response.status() === 204, { timeout: 60_000 }),
    action(),
  ]);
}

function project(client, action, args = {}) {
  return client.read("domain_call", { domain: "project", action, args });
}

async function createLargerProject(page, client, original) {
  const { inputSchema } = await client.read("domain_describe", { domain: "project", action: "create" });
  const supportsSize = Boolean(inputSchema.properties?.size);
  const initial = await client.read("scene_state");
  const name = "直连大型测试工程";
  const created = await project(client, "create", {
    opId: randomUUID(), guards: initial.guards, name,
    ...(supportsSize && { size: larger }),
  });
  assert.equal(created.switched, true);
  assert.notEqual(created.projectId, original.projectId);
  await heading(page, name);
  let scene = await client.read("scene_state");
  assert.equal(scene.projectId, created.projectId);

  const edge = { x: larger.width - 1, y: larger.height - 1, z: larger.length - 1 };
  if (supportsSize) assert.deepEqual(scene.dimensions, larger);
  // The f27 catalog has no create.size. An existing construction operation expands the blank project.
  const preview = await client.read("domain_call", { domain: "construction", action: "preview_operations", args: {
    opId: randomUUID(), guards: scene.guards, label: "远角石块", operations: [{ type: "set", from: edge, block: "stone" }],
  } });
  const opId = randomUUID();
  const { receipt } = await client.read("edit_commit", { opId, previewId: preview.previewId });
  assert.equal(receipt.changed, 1);
  scene = await client.read("scene_state");
  assert.deepEqual(scene.dimensions, larger);
  assert.equal(scene.blockCount, 1);
  assert.equal((await client.read("scene_read_blocks", {
    revision: scene.revision, box: { from: edge, to: edge },
  })).blocks[0][3], "stone");
  assert.deepEqual(await client.read("edit_receipt", { opId }), receipt);
  console.log(supportsSize ? "Direct project.create accepted size 44×24×36." :
    "Baseline project.create has no size input. Direct construction expanded the project to 44×24×36.");
  return { ...created, name, opId };
}

async function verifyClipboardAndSwitches(context, base) {
  const page = await openStudio(context, base);
  const events = monitorStudio(page, base);
  try {
    const originalTitle = await titleOf(page).innerText();
    await captureTestClipboard(page);
    await button(page, "复制接入提示语").click();
    await expect.poll(() => page.evaluate(() => window.testClipboard.writes)).toBe(1);
    assert.deepEqual(events, []);
    await captureTestClipboard(page, { deny: true });
    const grant = await requestDirectGrant(page, base, () => directGrantButton(page).evaluate(element => {
      element.click();
      element.click();
    }));
    await expect(fallbackCopy(page)).toBeVisible();
    await expect(status(page)).toHaveCount(0);
    await expect(pairCode(page)).toHaveCount(0);
    await assertStudioHasNoBearer(page, grant.accessToken);
    assert.equal(events.filter(path => path === "/studio/connect").length, 1);
    await page.evaluate(() => { window.testClipboard.deny = false; });
    await fallbackCopy(page).click();
    const token = await copiedDirectToken(page, base, grant);
    await expect(fallbackCopy(page)).toHaveCount(0);
    await assertStudioHasNoBearer(page, token);
    await button(page, "复制接入提示语").click();
    await expect.poll(() => page.evaluate(() => window.testClipboard.text.includes("OAuth"))).toBe(true);
    assert.equal(await page.evaluate(secret => window.testClipboard.text.includes(secret), token), false);

    for (const credential of [undefined, randomUUID()]) {
      assert.equal((await mcp(base, credential, "tools/list")).status, 401);
    }
    const direct = await workspaceClient(base, token);
    const original = await direct.read("scene_state");
    await expect(status(page)).toBeVisible();
    const created = await createLargerProject(page, direct, original);
    const select = async id => {
      const { guards } = await direct.read("scene_state");
      return project(direct, "select", { opId: randomUUID(), guards, id });
    };
    assert.equal((await select(original.projectId)).switched, true);
    await heading(page, originalTitle);
    assert.equal((await direct.read("scene_state")).projectId, original.projectId);
    assert.equal((await select(created.projectId)).switched, true);
    await heading(page, created.name);
    assert.deepEqual((await direct.read("scene_state")).dimensions, larger);
    await assertStudioHasNoBearer(page, token);
    assert.equal(JSON.stringify(await exportSnapshot(page)).includes(token), false);
    assert.equal(events.filter(path => path === "/studio/connect").length, 1, "Controlled switches should retain the direct registration");

    const { guards } = await direct.read("scene_state");
    page.once("dialog", dialog => dialog.accept());
    const deleted = await project(direct, "delete", { opId: randomUUID(), guards, id: created.projectId, name: created.name });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.projectId, original.projectId);
    await heading(page, originalTitle);
    assert.equal((await direct.read("scene_state")).projectId, original.projectId);
    assert.equal((await project(direct, "list")).projects.some(item => item.id === created.projectId), false);

    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByLabel("名称").fill("人工切换目标");
    await confirmClose(page, base, () => button(page, "创建工程").click());
    await heading(page, "人工切换目标");
    await assertRevoked(base, token, created.opId);

    const newDirect = await authorizeDirectWorkspace(page, base);
    await newDirect.read("scene_state");
    await confirmClose(page, base, () => switchManually(page, originalTitle));
    await assertRevoked(base, newDirect.token, created.opId);
    await assertStudioHasNoBearer(page, newDirect.token);
    await expect(fallbackCopy(page)).toHaveCount(0);
  } finally {
    await page.close();
  }
}

async function verifyModeSwitch(context, base) {
  const page = await openStudio(context, base);
  try {
    const events = monitorStudio(page, base);
    const direct = await authorizeDirectWorkspace(page, base);
    const { projectId } = await direct.read("scene_state");
    const release = Promise.withResolvers();
    const closeUrl = base + "/studio/close";
    await page.route(closeUrl, route => route.fulfill({ status: 503, json: { error: "unavailable" } }), { times: 1 });
    await oauthGrantButton(page).click();
    await expect(page.getByRole("alert")).toContainText("撤销尚未确认");
    assert.equal(events.filter(path => path === "/studio/connect").length, 1);
    const holdClose = async route => {
      await release.promise;
      await route.continue();
    };
    await page.route(closeUrl, holdClose);
    try {
      await Promise.all([
        page.waitForRequest(request => request.url() === closeUrl),
        oauthGrantButton(page).click(),
      ]);
      await expect(pairCode(page)).toHaveCount(0);
      assert.equal(events.filter(path => path === "/studio/connect").length, 1);
      const registered = page.waitForResponse(response => response.url() === base + "/studio/connect" && response.status() === 201);
      release.resolve();
      assert.equal((await registered).request().postDataJSON().authMode, "oauth");
    } finally {
      release.resolve();
      await page.unroute(closeUrl, holdClose);
    }
    await expect(pairCode(page)).toBeVisible();
    await assertRevoked(base, direct.token, randomUUID());
    await assertStudioHasNoBearer(page, direct.token);
    const oauth = await workspaceClient(base, await authorizeInBrowser(
      context, await pairCode(page).textContent(), await titleOf(page).innerText(), base, fourHours,
    ));
    assert.equal((await oauth.read("scene_state")).projectId, projectId);
    assert.equal(events.filter(path => path === "/studio/connect").length, 2);

    const resumedDirect = await authorizeDirectWorkspace(page, base);
    assert.equal((await resumedDirect.read("scene_state")).projectId, projectId);
    assert.equal((await oauth.read("scene_state", {}, true)).error.code, "window_closed");
    assert.deepEqual(events.filter(path => path === "/studio/connect" || path === "/studio/close"), [
      "/studio/connect", "/studio/close", "/studio/close", "/studio/connect", "/studio/close", "/studio/connect",
    ]);
  } finally {
    await page.close();
  }
}

async function verifyLegacyRelay(context, base) {
  const page = await openStudio(context, base);
  try {
    const events = monitorStudio(page, base);
    await captureTestClipboard(page);
    // Old relays ignore authMode and return an OAuth short code.
    await page.route(base + "/studio/connect", async route => {
      const registration = route.request().postDataJSON();
      delete registration.authMode;
      await route.continue({ postData: JSON.stringify(registration) });
    }, { times: 1 });
    await confirmClose(page, base, () => directGrantButton(page).click());
    await expect(page.getByRole("alert")).toContainText("只支持 OAuth");
    await expect(pairCode(page)).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.testClipboard.writes), 0);
    assert.deepEqual(events.filter(path => path !== "/studio/poll"), ["/studio/connect", "/studio/close"]);
    const oauth = await authorizeWorkspace(page, base, await titleOf(page).innerText(), fourHours);
    assert.ok((await oauth.read("scene_state")).projectId);
  } finally {
    await page.close();
  }
}

async function verifyRevealAndLateRegistration(context, base) {
  const page = await openStudio(context, base);
  try {
    await captureTestClipboard(page, { deny: true });
    const revealed = await requestDirectGrant(page, base);
    await expect(fallbackCopy(page)).toBeVisible();
    await assertStudioHasNoBearer(page, revealed.accessToken);
    await button(page, "显示一次").click();
    const manual = page.getByRole("textbox", { name: /直连提示语/ });
    assert.equal((await manual.inputValue()).includes(revealed.accessToken), true, "Reveal should deliver the bearer on request");
    await manual.blur();
    await expect(manual).toHaveCount(0);
    await expect(fallbackCopy(page)).toHaveCount(0);
    await assertStudioHasNoBearer(page, revealed.accessToken);
    await confirmClose(page, base, () => disconnect(page));
    await assertRevoked(base, revealed.accessToken, randomUUID());

    const responseStatus = Promise.withResolvers();
    const releaseResponse = Promise.withResolvers();
    let lateToken;
    await page.route(base + "/studio/connect", async route => {
      const response = await route.fetch();
      ({ accessToken: lateToken } = await response.json());
      responseStatus.resolve(response.status());
      await releaseResponse.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      await directGrantButton(page).click();
      await expect.poll(() => lateToken !== undefined).toBe(true);
      assert.equal(await responseStatus.promise, 201);
      await confirmClose(page, base, async () => {
        await button(page, "新建建筑").click();
        await page.getByRole("dialog").getByLabel("名称").fill("响应延迟切换目标");
        await button(page, "创建工程").click();
      });
      await heading(page, "响应延迟切换目标");
      releaseResponse.resolve();
      await assertRevoked(base, lateToken, randomUUID());
      await assertStudioHasNoBearer(page, lateToken);
      assert.equal(await page.evaluate(() => window.testClipboard.writes), 1, "Late registration must not copy into another project");
      await expect(fallbackCopy(page)).toHaveCount(0);
    } finally {
      releaseResponse.resolve();
    }
  } finally {
    await page.close();
  }
}

async function verifyWindowClose(context, base) {
  const page = await openStudio(context, base);
  const other = await openStudio(context, base);
  try {
    const first = await authorizeDirectWorkspace(page, base);
    const second = await authorizeDirectWorkspace(other, base);
    const { projectId } = await first.read("scene_state");
    assert.equal((await second.read("scene_state")).projectId, projectId);
    await Promise.all([page.waitForEvent("close"), page.close({ runBeforeUnload: true })]);
    // The departing renderer may not expose its keepalive response to Playwright.
    await expect.poll(async () => (await mcp(base, first.token, "ping")).status).toBe(401);
    await assertRevoked(base, first.token, randomUUID());
    assert.equal((await second.read("scene_state")).projectId, projectId);
    await confirmClose(other, base, () => disconnect(other));
    await assertRevoked(base, second.token, randomUUID());
  } finally {
    await page.close();
    await other.close();
  }
}

async function verifyRegistrationFailure(context, base) {
  const page = await openStudio(context, base);
  try {
    await captureTestClipboard(page, { deny: true });
    const connectUrl = base + "/studio/connect";
    let token;
    await page.route(connectUrl, async route => {
      const response = await route.fetch();
      ({ accessToken: token } = await response.json());
      await route.fulfill({ response, status: 200 });
    }, { times: 1 });
    await confirmClose(page, base, () => directGrantButton(page).click());
    await expect(page.getByRole("alert")).toContainText("未收到有效的中继授权");
    assert.equal(await page.evaluate(() => window.testClipboard.writes), 0, "HTTP 200 must never trigger bearer copy");
    await expect(fallbackCopy(page)).toHaveCount(0);
    await assertStudioHasNoBearer(page, token);
    await assertRevoked(base, token, randomUUID());

    await page.route(connectUrl, route => route.abort("connectionreset"), { times: 1 });
    await Promise.all([
      page.waitForResponse(response => response.url() === base + "/studio/close" && response.status() === 410),
      directGrantButton(page).click(),
    ]);
    await expect(page.getByRole("alert")).toContainText("未收到有效的中继授权");
    assert.equal(await page.evaluate(() => window.testClipboard.writes), 0);
    const recovered = await authorizeDirectWorkspace(page, base);
    assert.ok((await recovered.read("scene_state")).projectId, "A later attempt should recover after Relay confirms the failed lease is absent");
  } finally {
    await page.close();
  }
}

export async function verifyDirectGrants(browser, base) {
  for (const run of [
    verifyClipboardAndSwitches, verifyModeSwitch, verifyLegacyRelay,
    verifyRevealAndLateRegistration, verifyWindowClose, verifyRegistrationFailure,
  ]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      await run(context, base);
    } finally {
      await context.close();
    }
  }
  console.log("Direct MCP passed clipboard fallback, controlled and manual project switches, OAuth handoff, old relay fallback and window revocation.");
}
