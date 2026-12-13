import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { startTestVite } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
const { row, keys: [, id] } = fixture("workflow-view-keys").vectors[0];
const { image, cachedImage, cases } = fixture("workflow-view-save");
const request = { id, projectId: row.id, generation: 5, runVersion: 1, image };

test("dedicated workflow view save matches the native storage cases", async t => {
  const server = await startTestVite();
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = new URL("view-save-test", server.resolvedUrls.local[0]).href;
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto(url);
  await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { projectIdbTransaction } = await import("/src/projectIdb.ts");
    window.storage = libraryStorage();
    window.seedViewCase = (row, request, cachedImage, setup) => {
      if (setup === "missingSchemaVersion") delete row.run.schemaVersion;
      if (setup === "wrongSchemaVersion") row.run.schemaVersion = 1;
      if (setup === "archived") row.archived = true;
      return projectIdbTransaction(["projects", "workflowRuns", "workflowViews"], "readwrite", ({ transaction }, done) => {
        const projects = transaction.objectStore("projects");
        const runs = transaction.objectStore("workflowRuns");
        const views = transaction.objectStore("workflowViews");
        projects.clear();
        runs.clear();
        views.clear();
        if (setup !== "missingProject") projects.add({ id: row.id, generation: request.generation });
        if (setup !== "missingRun") runs.add(row);
        if (setup === "cachedView") views.add({ id: request.id, projectId: row.id, image: cachedImage });
        done();
      });
    };
  });

  for (const variant of cases) {
    await t.test(variant.name, async () => {
      const result = await page.evaluate(async ({ row, request, cachedImage, variant }) => {
        await window.seedViewCase(row, request, cachedImage, variant.setup);
        const attempt = { ...request, ...variant.request };
        if (variant.setup === "oversizedPng") attempt.image.data = "iVBORw0KGgo" + "A".repeat(4 * 1024 * 1024 - 7);
        const outcome = await window.storage.saveWorkflowView(attempt).then(
          saved => saved ? "saved" : "conflict",
          error => ({ error: error.message }),
        );
        const stored = await window.storage.get("workflowViews", request.id);
        const foreign = attempt.id === request.id ? undefined : await window.storage.get("workflowViews", attempt.id);
        return { outcome, stored, foreign };
      }, { row, request, cachedImage, variant });
      if (variant.expected === "invalid") {
        assert.match(result.outcome.error, /workflow view/iu);
      } else {
        assert.equal(result.outcome, variant.expected);
      }
      const savedImage = variant.expected === "saved" ? image : variant.setup === "cachedView" ? cachedImage : undefined;
      assert.deepEqual(result.stored, savedImage && { id, projectId: row.id, image: savedImage });
      assert.equal(result.foreign, undefined);
    });
  }

  await t.test("concurrent saves store only the winning bytes", async () => {
    const result = await page.evaluate(async ({ row, request, cachedImage }) => {
      await window.seedViewCase(row, request, cachedImage);
      const second = { ...request, image: cachedImage };
      const outcomes = await Promise.all([window.storage.saveWorkflowView(request), window.storage.saveWorkflowView(second)]);
      return { outcomes, stored: await window.storage.get("workflowViews", request.id) };
    }, { row, request, cachedImage });
    assert.equal(result.outcomes.filter(Boolean).length, 1);
    assert.deepEqual(result.stored.image, result.outcomes[0] ? image : cachedImage);
  });

  await t.test("desktop adapter sends the dedicated Tauri command and propagates its result", async () => {
    const result = await page.evaluate(async request => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const calls = [];
      window.__TAURI__ = { core: { invoke: async (...args) => { calls.push(args); return false; } } };
      return { saved: await libraryStorage().saveWorkflowView(request), calls };
    }, request);
    assert.deepEqual(result, { saved: false, calls: [["library_save_workflow_view", { request }]] });
  });
});
