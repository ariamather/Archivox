import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { authorizeWorkspace, localWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { openCliClient } from "./cli-client.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

async function hostedContract(browser, base) {
  const context = await browser.newContext();
  const clients = [];
  try {
    const page = await context.newPage();
    await page.goto(base);
    await saved(page);
    const title = await page.locator("h1").innerText();
    const grant = await authorizeWorkspace(page, base, title, { expectedGrantSeconds: 4 * 60 * 60 });
    const otherPage = await context.newPage();
    await otherPage.goto(base);
    await saved(otherPage);
    const other = await authorizeWorkspace(otherPage, base, await otherPage.locator("h1").innerText());
    for (const kind of ["codex", "claude"]) {
      const cli = await openCliClient(kind, base, grant.token);
      clients.push(cli);
      const domains = await cli.call("domain_describe");
      assert.equal(domains.items.length, 9, kind);
      assert.ok(domains.items.some(item => item.domain === "workflow"), kind);
    }
    const [codex, claude] = clients;
    const state = await codex.call("scene_state");
    const region = await codex.call("scene_read_blocks", { revision: state.revision, box: {
      from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 0, z: 0 },
    } });
    assert.equal(region.revision, state.revision);
    const opId = "cli-workflow-create";
    const creation = { domain: "workflow", action: "create", args: { guards: state.guards, opId } };
    const created = await codex.call("domain_call", creation);
    assert.ok(created.run.runId);
    const again = await claude.call("domain_call", creation);
    assert.equal(again.run.runId, created.run.runId);
    const receipt = await claude.call("edit_receipt", { opId });
    assert.equal(receipt.action, "workflow.create");
    assert.equal(receipt.status, "committed");
    assert.equal((await other.read("edit_receipt", { opId })).status, "unknown");
    assert.deepEqual(created.receipt, receipt);
    await Promise.all([
      page.waitForResponse(response => response.url() === base + "/studio/close" && response.status() === 204),
      button(page, "断开连接").click(),
    ]);
    assert.deepEqual(await codex.call("edit_receipt", { opId }), receipt);

  } finally {
    await Promise.all(clients.map(client => client.close()));
    await context.close();
  }
}

async function startLocalProcess(build, port, traffic) {
  const module = new URL("../../apps/web/server.mjs", import.meta.url).href;
  const source = `
    import { createWebRelay, readStudioBuild } from ${JSON.stringify(module)};
    const relay = createWebRelay({ port: Number(process.argv[2]), serveUi: await readStudioBuild(process.argv[1]) });
    relay.server.on("request", request => {
      if (request.url !== "/mcp") return;
      process.send({ authorizationPresent: Object.hasOwn(request.headers, "authorization"),
        originPresent: Object.hasOwn(request.headers, "origin") });
    });
    relay.server.on("listening", () => process.send({ base: relay.base }));
    relay.listen();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source, build, String(port)],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let closing = false;
  const exited = once(child, "exit");
  async function close() {
    if (!closing) {
      closing = true;
      child.kill();
    }
    await exited;
  }
  try {
    const [message] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15_000) }),
      exited.then(() => { throw new Error("Local Web Relay exited before it listened"); }),
    ]);
    child.on("message", event => traffic.push(event));
    return { base: message.base, pid: child.pid, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function localContract(browser, build) {
  const traffic = [];
  const clients = [];
  const context = await browser.newContext();
  let process;
  try {
    process = await startLocalProcess(build, 0, traffic);
    const { base, pid } = process;
    const port = Number(new URL(base).port);
    const page = await context.newPage();
    await page.goto(base);
    const api = await localWorkspace(page, base);
    const expected = await api.read("scene_state");
    const start = traffic.length;
    for (const kind of ["codex", "claude"]) {
      const client = await openCliClient(kind, base);
      clients.push(client);
      assert.equal((await client.call("domain_describe")).items.length, 9, kind);
      assert.equal((await client.call("scene_state")).projectId, expected.projectId, kind);
    }
    const [codex, claude] = clients;
    const opId = randomUUID();
    const creation = { domain: "workflow", action: "create", args: { opId, guards: expected.guards } };
    const initial = await codex.call("domain_call", creation);
    assert.equal((await claude.call("domain_call", creation)).run.runId, initial.run.runId);
    assert.deepEqual(await claude.call("edit_receipt", { opId }), initial.receipt);
    assert.ok(traffic.length > start);
    assert.ok(traffic.slice(start).every(row => !row.authorizationPresent && !row.originPresent));
    await process.close();
    process = await startLocalProcess(build, port, traffic);
    assert.equal(process.base, base);
    assert.notEqual(process.pid, pid);
    await localWorkspace(page, base, expected.name);
    for (const client of clients) {
      assert.equal((await client.call("scene_state")).projectId, expected.projectId);
      assert.deepEqual(await client.call("edit_receipt", { opId }), initial.receipt);
      assert.equal((await client.call("domain_call", creation)).run.runId, initial.run.runId);
    }
    assert.ok(traffic.every(row => !row.authorizationPresent && !row.originPresent));
    assert.equal((await api.read("scene_state")).revision, expected.revision);
    console.log("Local Codex and Claude kept one durable operation across a same-URL Relay process restart (no Authorization or Origin headers).");
  } finally {
    try { await Promise.all(clients.map(client => client.close())); }
    finally {
      try { await context.close(); }
      finally { await process?.close(); }
    }
  }
}

await withStudioBrowser(async (browser, base, build) => {
  await hostedContract(browser, base);
  console.log("Hosted Codex and Claude shared an OAuth grant, with other-window isolation and a close-time receipt.");
  await localContract(browser, build);
}, { hostedOAuth: true });

await writeVerifyMarker(import.meta.url);
