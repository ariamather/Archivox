import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { button, expect, saved } from "../agent/browser-harness.mjs";
import { startTestVite } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const title = "云杉小屋";
const renamed = "另一个标签页保存的名称";
const firstRequest = "请检查屋顶";
const secondRequest = "请检查入口";

const requestList = page => page.getByRole("list", { name: "已提交的协作请求" });
const request = (page, text) => requestList(page).getByText(text, { exact: true });
const projectTitle = page => page.locator(".project-title");

function inboxReadProbe() {
  return {
    name: "hold-inbox-read-result",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/src/buildRequests.ts")) return;
      const entry = "export async function readBuildRequests(";
      assert.equal(code.split(entry).length, 2);
      // Delay delivery after IndexedDB has closed the read transaction so newer reads and writes can finish.
      return code.replace(entry, "async function readStoredBuildRequests(") + `
        export async function readBuildRequests(...args: Parameters<typeof readStoredBuildRequests>) {
          const read = readStoredBuildRequests(...args);
          const probe = (window as any).inboxReadProbe;
          return probe ? probe.observe(args[0], read) : read;
        }
      `;
    },
  };
}

async function submit(page, text) {
  await page.getByRole("textbox", { name: "给 Agent 的协作请求" }).fill(text);
  await button(page, "提交协作请求").click();
  await expect(request(page, text)).toBeVisible();
}

async function rename(page) {
  await projectTitle(page).click();
  const dialog = page.getByRole("dialog", { name: "重命名工程" });
  await dialog.getByLabel("名称").fill(renamed);
  await button(dialog, "保存").click();
  await saved(page);
}

test("Studio inbox reads across project reloads", { timeout: 180_000 }, async t => {
  const server = await startTestVite({ logLevel: "error", plugins: [inboxReadProbe()] }, { startPort: 18480 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());

  async function scenario(name, run, { holdInitial = false } = {}) {
    await t.test(name, async () => {
      const context = await browser.newContext();
      try {
        await context.route("https://piston-data.mojang.com/**", route => route.abort());
        const sender = await context.newPage();
        await sender.goto(base);
        await saved(sender);
        if (holdInitial) await submit(sender, firstRequest);
        const receiver = await context.newPage();
        await receiver.addInitScript(hold => {
          const probe = window.inboxReadProbe = {
            hold, started: [], held: undefined, done: [],
            async observe(projectId, read) {
              const index = probe.started.push(projectId) - 1;
              const gate = probe.hold ? Promise.withResolvers() : undefined;
              probe.hold = false;
              const result = await read;
              if (gate) {
                probe.held = { index, requests: result.requests.map(request => request.text), release: gate.resolve };
                await gate.promise;
              }
              probe.done.push(index);
              return result;
            },
          };
        }, holdInitial);
        const errors = [];
        receiver.on("pageerror", error => errors.push(error.message));
        await receiver.goto(base);
        await saved(receiver);
        await expect(projectTitle(receiver)).toHaveText(title);
        if (!holdInitial) {
          await expect.poll(() => receiver.evaluate(() => window.inboxReadProbe.done)).toContain(0);
          await receiver.evaluate(() => { window.inboxReadProbe.hold = true; });
          await submit(sender, firstRequest);
        }
        await expect.poll(() => receiver.evaluate(() => window.inboxReadProbe.held?.requests)).toEqual([firstRequest]);
        await expect(request(receiver, firstRequest)).toHaveCount(0);
        const releaseRead = () => receiver.evaluate(async () => {
          window.inboxReadProbe.held.release();
          // Let the hook's promise continuation and any React publication run before returning.
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await run({ sender, receiver, releaseRead });
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });
  }

  async function readAfterRename({ sender, receiver, releaseRead }) {
    await rename(sender);
    await expect(projectTitle(receiver)).toHaveText(renamed);
    await releaseRead();
    await expect(request(receiver, firstRequest)).toBeVisible();
  }

  await scenario("recovers the first inbox load after a same-project reload", readAfterRename, { holdInitial: true });
  await scenario("recovers a broadcast refresh after a same-project reload", readAfterRename);

  await scenario("a newer inbox refresh wins when an older read completes last", async ({ sender, receiver, releaseRead }) => {
    await rename(sender);
    await expect(projectTitle(receiver)).toHaveText(renamed);
    await submit(sender, secondRequest);
    await expect(request(receiver, secondRequest)).toBeVisible();
    await releaseRead();
    await expect(request(receiver, firstRequest)).toBeVisible();
    await expect(request(receiver, secondRequest)).toBeVisible();
    assert.deepEqual(await receiver.evaluate(() => window.inboxReadProbe.done), [0, 2, 1]);
  });

  await scenario("a late read from the previous project cannot populate the new inbox", async ({ receiver, releaseRead }) => {
    await button(receiver, "工程库").click();
    await button(receiver.getByRole("dialog", { name: "本机工程" }), "新建工程").click();
    const dialog = receiver.getByRole("dialog", { name: "新建工程" });
    await dialog.getByLabel("名称").fill("另一个工程");
    await button(dialog, "创建工程").click();
    await saved(receiver);
    await expect(projectTitle(receiver)).toHaveText("另一个工程");
    await expect.poll(() => receiver.evaluate(() => window.inboxReadProbe.done)).toContain(2);
    const projects = await receiver.evaluate(() => window.inboxReadProbe.started);
    assert.equal(projects.length, 3);
    assert.notEqual(projects[1], projects[2]);
    await releaseRead();
    await expect(requestList(receiver)).toHaveCount(0);
    assert.deepEqual(await receiver.evaluate(() => window.inboxReadProbe.done), [0, 2, 1]);
  });
});
