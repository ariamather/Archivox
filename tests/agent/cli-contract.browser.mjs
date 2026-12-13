import assert from "node:assert/strict";
import { authorizeDirectWorkspace, authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { openCliClient } from "./cli-client.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

await withStudioBrowser(async (browser, base) => {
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

    const direct = await authorizeDirectWorkspace(page, base);
    for (const kind of ["codex", "claude"]) {
      const cli = await openCliClient(kind, base, direct.token);
      clients.push(cli);
      const domains = await cli.call("domain_describe");
      assert.equal(domains.items.length, 9, kind);
      const scene = await cli.call("scene_state");
      assert.equal(scene.projectId, state.projectId, kind);
      assert.deepEqual(scene.dimensions, state.dimensions, kind);
      assert.equal((await cli.call("edit_receipt", { opId })).status, "unknown", kind);
    }
    await expect(page.getByText("已连接此工程", { exact: true })).toBeVisible();
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await context.close();
  }
});

await writeVerifyMarker(import.meta.url);
