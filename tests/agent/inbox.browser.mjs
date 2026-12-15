import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "云杉小屋";
const requestText = "请核对两张参考图。";
const newInput = "换一个照明思路。";
const draftResult = "已读取两张不同参考图。";
const requests = page => page.getByRole("list", { name: "已提交的协作请求" });
const card = (page, text) => requests(page).getByRole("listitem").filter({ hasText: text });
const guards = context => ({ projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision });

async function submit(page, text, files = []) {
  if (files.length) await page.getByLabel("协作请求参考图片").setInputFiles(files);
  const input = page.getByRole("textbox", { name: "给 Agent 的协作请求" });
  await input.fill(text);
  await button(page, "提交协作请求").click();
  await expect(input).toHaveValue("");
  await expect(card(page, text)).toBeVisible();
  return (await card(page, text).getByLabel("请求 ID").textContent()).trim();
}

async function buildPhotos(page) {
  const generated = await page.evaluate(() => [
    ["roof.png", 17, 13, "#ef7342"], ["walls.png", 23, 19, "#3061ed"],
  ].map(([name, width, height, tone]) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = tone;
    ctx.fillRect(0, 0, width, height);
    return { name, mimeType: "image/png", data: canvas.toDataURL().split(",")[1] };
  }));
  return generated.map(({ data, ...file }) => ({ ...file, buffer: Buffer.from(data, "base64") }));
}

function verifyPngs(images) {
  assert.equal(images.length, 2);
  const bytes = images.map(data => Buffer.from(data, "base64"));
  assert.deepEqual(bytes.map(buffer => buffer.subarray(0, 8).toString("hex")),
    ["89504e470d0a1a0a", "89504e470d0a1a0a"]);
  assert.deepEqual(bytes.map(buffer => [buffer.readUInt32BE(16), buffer.readUInt32BE(20)]), [[17, 13], [23, 19]]);
}

async function askModel(page, base, requestId) {
  const errors = [];
  let turns = 0;
  const provider = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, tools } = JSON.parse(Buffer.concat(chunks));
      assert(tools.some(item => item.function.name === "domain_call"));
      const body = messages[0].role === "system" ? messages[1] : messages[0];
      const task = JSON.parse(typeof body.content === "string" ? body.content : body.content[0].text);
      assert.equal(task.requestId, requestId);
      let call;
      if (turns === 0) call = ["scene_state", {}];
      if (turns === 1) {
        const state = messages.find(message => message.role === "tool");
        assert.deepEqual(JSON.parse(state.content).newRequests.map(request => request.id), [requestId],
          "A different client can receive the request even after MCP read it.");
        call = ["domain_call", { domain: "inbox", action: "images", args: { requestId } }];
      }
      if (turns === 2) {
        const images = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .filter(part => part.type === "image_url").map(part => part.image_url.url.split(",")[1]);
        verifyPngs(images);
      }
      turns++;
      const message = call ? { role: "assistant", content: null, tool_calls: [{ id: "turn_" + turns, type: "function",
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: "assistant", content: draftResult };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      errors.push(error);
      response.writeHead(502).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(`http://127.0.0.1:${provider.address().port}/v1`);
    await page.getByLabel("模型标识").fill("inbox-test");
    await page.getByLabel("API Key", { exact: true }).fill("test-credential");
    await button(page, "保存模型设置").click();
    await button(card(page, requestText), "用此请求询问模型").click();
    await expect(page.getByRole("textbox", { name: "建筑任务", exact: true })).toHaveValue(requestText);
    await page.getByLabel("允许模型查看建筑截图").check();
    assert.equal(turns, 0);
    await button(page, "请求模型预览").click();
    try { await expect(page.locator(".agent-result")).toHaveText(draftResult, { timeout: 18000 }); }
    catch (error) { throw errors[0] ?? error; }
    assert.equal(turns, 3);
  } finally {
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  }
}

async function verifyOwnerIsolation(browser, base) {
  const session = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const firstPage = await session.newPage();
    await firstPage.goto(base);
    await saved(firstPage);
    const first = await authorizeWorkspace(firstPage, base, title);
    const original = await first.read("scene_state");
    const secondPage = await session.newPage();
    await secondPage.goto(base);
    await saved(secondPage);
    const second = await authorizeWorkspace(secondPage, base, title);
    assert.notEqual(first.token, second.token);
    assert.equal((await second.read("scene_state")).projectId, original.projectId);

    const position = { x: 0, y: 0, z: 0 };
    const sameOpId = "owner-isolation-same-operation";
    const getReceipt = (client, opId = sameOpId) => client.read("edit_receipt", { opId });
    async function stage(client, state, opId = "owner-isolation-stage") {
      await client.read("domain_call", { domain: "construction", action: "set_selection", args: {
        opId: crypto.randomUUID(), guards: (await client.read("scene_state")).guards, box: { from: position, to: position },
      } });
      const { guards } = await client.read("scene_selection");
      const preview = await client.read("edit_preview", { opId, guards, edit: { kind: "cells", edits: [{ position, state }] } });
      assert.equal(preview.diff.changed, 1);
      return preview;
    }
    const previewCard = page => page.getByRole("article", { name: "建造改动预览" });
    async function cannotApply(client, previewId, opId = sameOpId) {
      const result = await client.read("edit_commit", { opId, previewId }, true);
      assert.equal(result.error.code, "preview_expired");
    }
    async function expectRevision(client, revision) {
      await expect.poll(async () => (await client.rpc("tools/call", { name: "scene_state", arguments: {} }))
        .structuredContent?.revision).toBe(revision);
    }

    const secondCandidate = await stage(second, "minecraft:gold_block");
    await expect(previewCard(secondPage)).toBeVisible();
    await expect(previewCard(firstPage)).toBeHidden();
    await cannotApply(first, secondCandidate.previewId);
    assert.equal((await getReceipt(first)).status, "unknown");
    const secondInput = { opId: sameOpId, previewId: secondCandidate.previewId };
    const secondReceipt = (await second.read("edit_commit", secondInput)).receipt;
    assert.equal(secondReceipt.opId, sameOpId);
    await expectRevision(first, secondReceipt.after);
    assert.equal((await getReceipt(first)).status, "unknown");
    await cannotApply(first, secondCandidate.previewId);

    const firstCandidate = await stage(first, "minecraft:diamond_block");
    await expect(previewCard(firstPage)).toBeVisible();
    await expect(previewCard(secondPage)).toBeHidden();
    assert.deepEqual(await second.read("edit_commit", secondInput), { receipt: { ...secondReceipt, replayed: true } });
    const firstReceipt = (await first.read("edit_commit", { opId: sameOpId, previewId: firstCandidate.previewId })).receipt;
    assert.equal(firstReceipt.opId, sameOpId);
    assert.equal(firstReceipt.before, secondReceipt.after);
    assert.notEqual(firstReceipt.resultRef, secondReceipt.resultRef);
    await expectRevision(second, firstReceipt.after);
    assert.deepEqual(await getReceipt(first), firstReceipt);
    assert.deepEqual(await getReceipt(second), secondReceipt);

    const program = await first.read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guards(await first.read("scene_state")), label: "Owner test", code: "voxel.block(1, 0, 0, 'minecraft:emerald_block');" } });
    const inspect = { revision: program.revision, previewId: program.previewId };
    assert.equal((await first.read("scene_inspect", inspect)).previewId, program.previewId);
    await expectRevision(second, program.revision);
    const hidden = await second.read("scene_inspect", inspect, true);
    assert.match(hidden.error.message, /previewId.*agent session/);
    const denied = await second.read("edit_commit", { opId: crypto.randomUUID(), previewId: program.previewId }, true);
    assert.match(denied.error.message, /previewId.*agent session/);
    const accepted = await first.read("edit_commit", { opId: "program-owner-commit", previewId: program.previewId });
    assert.equal(accepted.applied, true);
    assert.equal(accepted.receipt.after, program.revision + 1);

    const oldPreview = await stage(first, "minecraft:iron_block", "preview-before-relay-handoff");
    await expect(previewCard(firstPage)).toBeVisible();
    const transfer = await first.read("domain_call", { domain: "project", action: "create", args: { guards: guards(await first.read("scene_state")), name: "Relay handoff target", opId: "owner-test:handoff" } });
    assert.notEqual(transfer.projectId, original.projectId);
    assert.equal((await first.read("scene_state")).projectId, transfer.projectId);
    await expect(firstPage.getByText("已连接此工程")).toBeVisible();
    await expect(previewCard(firstPage)).toBeHidden();
    assert.equal((await getReceipt(first)).status, "unknown");
    await cannotApply(first, oldPreview.previewId, "commit-before-relay-handoff");
    assert.equal((await second.read("scene_state")).projectId, original.projectId);

    await first.read("domain_call", { domain: "project", action: "select", args: { opId: crypto.randomUUID(), guards: guards(await first.read("scene_state")), id: original.projectId } });
    await expect(firstPage.getByText("已连接此工程")).toBeVisible();
    assert.equal((await first.read("scene_state")).projectId, original.projectId);
    await cannotApply(first, oldPreview.previewId, "commit-before-relay-handoff");
    assert.equal((await getReceipt(first, "commit-before-relay-handoff")).status, "unknown");
    assert.deepEqual(await getReceipt(first), firstReceipt);
    assert.deepEqual(await getReceipt(second), secondReceipt);
  } finally {
    await session.close();
  }
}

await withStudioBrowser(async (browser, base) => {
  const session = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await session.addInitScript(() => {
    window.galleryFixture = { signedIn: false, offers: [] };
    window.voxelStudioPublishHost = { origin: location.origin, signedIn: () => window.galleryFixture.signedIn,
      openPublishDialog: offer => {
        window.galleryFixture.offers.push(offer);
        const dialog = document.createElement("dialog");
        dialog.setAttribute("aria-label", "画廊发布确认");
        dialog.textContent = offer.name;
        document.body.appendChild(dialog);
        dialog.showModal();
      } };
  });
  const page = await session.newPage();
  await page.goto(base);
  await saved(page);
  const mcp = await authorizeWorkspace(page, base, title);
  const inactive = await mcp.read("domain_call", { domain: "inbox", action: "wait", args: { afterContextRevision: 0, timeoutMs: 100 } });
  assert.equal(inactive.status, "idle");
  const id = await submit(page, requestText, await buildPhotos(page));
  assert.deepEqual((await mcp.read("scene_state")).newRequests.map(request => [request.id, request.photos]), [[id, 2]]);
  assert(!(await mcp.read("scene_state")).newRequests);
  await expect(card(page, requestText)).toContainText("Agent 已读");
  const photos = await mcp.call("domain_call", { domain: "inbox", action: "images", args: { requestId: id } });
  verifyPngs(photos.content.filter(part => part.type === "image").map(part => part.data));
  assert.equal(photos.structuredContent.photos.length, 2);
  await askModel(page, base, id);
  const context = await mcp.read("scene_context");
  assert.equal(context.live, true);
  assert.equal((await mcp.read("domain_call", { domain: "inbox", action: "wait", args: { afterContextRevision: context.contextRevision, timeoutMs: 65 } })).status, "waiting");
  assert.deepEqual(await mcp.read("domain_call", { domain: "inbox", action: "post", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, text: "两份参考已收到。", next: ["检查材料"] } }), { shown: true });
  await expect(page.getByRole("list", { name: "Agent 动态" })).toContainText("检查材料");
  const wake = mcp.read("domain_call", { domain: "inbox", action: "wait", args: { afterContextRevision: context.contextRevision, timeoutMs: 5000 } });
  const id2 = await submit(page, newInput);
  assert.equal((await wake).status, "changed");
  const changed = await mcp.read("scene_context");
  await mcp.call("domain_call", { domain: "inbox", action: "complete", args: { opId: crypto.randomUUID(), guards: guards(changed), ids: [id] } });
  await expect(card(page, requestText)).toContainText("已完成");
  assert.deepEqual((await mcp.read("scene_context")).requests.map(request => request.id), [id2]);
  await expect(card(page, newInput)).toContainText("Agent 已读");

  assert.deepEqual(await mcp.read("domain_call", { domain: "inbox", action: "suggest_publish", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, name: "院落" } }), { shown: false, reason: "not_signed_in" });
  await page.evaluate(() => { window.galleryFixture.signedIn = true; });
  assert.deepEqual(await mcp.read("domain_call", { domain: "inbox", action: "suggest_publish", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, name: "院落" } }), { shown: true });
  assert.deepEqual(await mcp.read("domain_call", { domain: "inbox", action: "suggest_publish", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, name: "院落" } }), { shown: false, reason: "already_offered" });
  assert.equal(await page.evaluate(() => window.galleryFixture.offers.length), 0);
  await button(page, "打开发布确认").click();
  await expect(page.getByRole("dialog", { name: "画廊发布确认" })).toHaveText("院落");
  await page.evaluate(() => document.querySelector("dialog[aria-label='画廊发布确认']").close());
  assert.equal(await page.evaluate(() => window.galleryFixture.offers.length), 1);

  const beforeFinish = await mcp.read("scene_context");
  const finishing = mcp.read("domain_call", { domain: "inbox", action: "wait", args: { afterContextRevision: beforeFinish.contextRevision, timeoutMs: 5000 } });
  await button(page, "结束协作").click();
  assert.equal((await finishing).status, "finished");
  const finished = await mcp.read("scene_context");
  assert.equal(finished.live, false);
  assert.equal(finished.finished, true);
  await submit(page, "开启新一轮协作。");
  const resumed = await mcp.read("scene_context");
  assert.equal(resumed.live, true);
  assert.equal(resumed.finished, false);

  await page.reload();
  await saved(page);
  const reopened = await authorizeWorkspace(page, base, title);
  const loaded = await reopened.call("domain_call", { domain: "inbox", action: "images", args: { requestId: id } });
  verifyPngs(loaded.content.filter(part => part.type === "image").map(part => part.data));
  await expect(card(page, requestText)).toContainText("已完成");

  const current = await reopened.read("scene_context");
  const switched = reopened.rpc("tools/call", { name: "domain_call",
    arguments: { domain: "inbox", action: "wait", args: { afterContextRevision: current.contextRevision, timeoutMs: 10_000 } } });
  await button(page, "工程库").click();
  await button(page, "新建工程").click();
  await page.getByLabel("名称").fill("隔离附件");
  await button(page, "创建工程").click();
  await saved(page);
  const boundary = (await switched).structuredContent;
  assert(boundary.status === "project_changed" || boundary.error?.code === "window_closed");
  const other = await authorizeWorkspace(page, base, "隔离附件");
  assert.equal((await other.read("domain_call", { domain: "inbox", action: "images", args: { requestId: id } }, true)).error.code, "request_not_found");
  console.log("Chrome MCP and Model API: two genuine photos, independent delivery, update, completion, wait, finish/resume, confirmation-only publish, reload, isolated project binding.");
  await session.close();
  await verifyOwnerIsolation(browser, base);
  console.log("Two OAuth owners isolated matching operation IDs, previews, and receipts. Relay handoff kept its owner across both project switches.");
}, { hostedOAuth: true });

await writeVerifyMarker(import.meta.url);
