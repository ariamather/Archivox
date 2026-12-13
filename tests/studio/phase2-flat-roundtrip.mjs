import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { requireNativeTestBinary, spawnNativeTestApp, withNativeTestVite } from "../support/native-test-host.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

// Run with PLAYWRIGHT_PATH and CHROME_PATH, or pass --native <absolute Tauri executable> to
// exercise the same fixture through the real WKWebView and SQLite commands.
// Add --exchange-from <dataDir printed by the other backend> to verify exchange.
const root = fileURLToPath(new URL("../../", import.meta.url));
const studio = path.join(root, "apps/studio");
const require = createRequire(import.meta.url);
const { values } = parseArgs({ options: {
  native: { type: "string" },
  "exchange-from": { type: "string" },
  "archive-dir": { type: "string" },
  report: { type: "string" },
} });
const binary = values.native === undefined ? null : requireNativeTestBinary(values.native);
const native = binary !== null;
const exchangeDir = values["exchange-from"] === undefined ? null : await realpath(values["exchange-from"]);
const archiveNames = ["flat.voxelproj", "full.voxelproj"];
const archiveSha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const entry = "/phase2-flat-entry.js";
const entryId = realpathSync(studio).split(path.sep).join("/") + entry;
let dir;
const consumed = {};
const fixtureUrls = {
  coreUrl: viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url)),
  schematicUrl: viteFsUrl(new URL("../../packages/schematic/src/index.ts", import.meta.url)),
  workflowUrl: viteFsUrl(new URL("../../packages/core/test/workflow-fixture.ts", import.meta.url)),
  exchange: Boolean(exchangeDir),
};
const { promise, resolve, reject } = Promise.withResolvers();
void promise.catch(() => {}); // Navigation can emit a page error before awaiting the result.
const script = `
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { projectExportRoundTrip } from ${JSON.stringify(viteFsUrl(new URL("./phase2-flat-fixture.mjs", import.meta.url)))};
const report = async (body) => fetch("/flat-result", { method: "POST", body: JSON.stringify(body) });
try {
  const result = await projectExportRoundTrip({ ...${JSON.stringify(fixtureUrls)}, React, createRoot, flushSync });
  await report({ status: "passed", ...result });
} catch (error) {
  await report({ status: "failed", error: String(error), stack: error?.stack });
}
`;
const serverConfig = { root: studio, configFile: false, logLevel: "error", esbuild: { jsx: "automatic" },
  server: { fs: { allow: [root] } },
  plugins: [{
    name: "phase2-flat-fixture",
    resolveId(source) { if (source === entry) return entryId; },
    load(id) { if (id === entryId) return script; },
    configureServer({ middlewares }) {
      middlewares.use("/flat-result", async (request, response) => {
        try {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const result = JSON.parse(Buffer.concat(chunks));
          response.end("OK");
          if (result.status === "passed") resolve(result);
          else reject(new Error(JSON.stringify(result)));
        } catch (error) { reject(error); }
      });
      middlewares.use("/flat-archive", async (request, response) => {
        const name = request.url.slice(1);
        const localNames = ["cancelled.voxelproj", ...archiveNames];
        const archive = name.slice("exchange-".length);
        const exchange = exchangeDir && request.method === "GET" && name.startsWith("exchange-") && archiveNames.includes(archive);
        if (!localNames.includes(name) && !exchange) {
          response.writeHead(404).end();
          return;
        }
        try {
          const filename = exchange ? path.join(exchangeDir, archive) : path.join(dir, name);
          if (request.method === "POST") {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            await writeFile(filename, Buffer.concat(chunks), { flag: "wx" });
            response.end("OK");
          } else {
            const file = await realpath(filename);
            const bytes = await readFile(file);
            if (exchange) consumed[archive] = { path: file, sha256: archiveSha256(bytes) };
            response.setHeader("Content-Type", "application/octet-stream");
            response.setHeader("Cache-Control", "no-store");
            response.end(bytes);
          }
        } catch (error) { response.writeHead(500).end(); reject(error); }
      });
      middlewares.use((request, response, next) => {
        if (request.url !== "/") return next();
        response.setHeader("Content-Type", "text/html");
        response.end(`<!doctype html><meta charset="utf-8"><title>Portable project round trip</title><script type="module" src="${entry}"></script>`);
      });
    },
  }],
};

async function run(server, lock) {
  const tmpDir = await realpath(tmpdir());
  if (values["archive-dir"] !== undefined) {
    await mkdir(values["archive-dir"], { mode: 0o700 });
    dir = await realpath(values["archive-dir"]);
  } else {
    dir = await mkdtemp(path.join(tmpDir, native ? "voxel-flat-sqlite-" : "voxel-flat-idb-"));
  }
  let closeApp, appDataDir, launch;
  const timeout = setTimeout(() => reject(new Error("portable project round trip timed out")), 120_000);
  try {
    let downloaded;
    if (native) {
      appDataDir = await mkdtemp(path.join(tmpDir, "voxel-flat-library-"));
      const app = await spawnNativeTestApp(binary, appDataDir);
      launch = app.launch;
      closeApp = () => app.close();
      void app.exited.then(([code, signal]) => reject(Error(`native process exited (${code ?? signal})`)), reject);
    } else {
      const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
      const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
      closeApp = () => browser.close();
      const page = await browser.newPage({ acceptDownloads: true });
      page.on("pageerror", reject);
      downloaded = page.waitForEvent("download", { timeout: 120_000 });
      void downloaded.catch(reject);
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
    }
    const report = await promise;
    assert.equal(report.native, native);
    assert.equal(report.exchange, Boolean(exchangeDir));
    assert.equal(report.steps, 32_769);
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith(".voxelproj")).sort(), archiveNames);
    if (downloaded) {
      const download = await downloaded;
      assert.equal(download.suggestedFilename(), "served-download.voxelproj");
      assert.deepEqual(await readFile(await download.path()), await readFile(path.join(dir, "flat.voxelproj")));
    }
    const exported = {};
    assert.deepEqual(Object.keys(consumed).sort(), exchangeDir ? archiveNames : []);
    assert.deepEqual(Object.keys(report.receivedSha256).sort(), exchangeDir ? archiveNames : []);
    for (const name of archiveNames) {
      const file = await realpath(path.join(dir, name));
      const sha256 = archiveSha256(await readFile(file));
      assert.equal(report.exportedSha256[name], sha256, `archive write changed ${name}`);
      exported[name] = { path: file, sha256 };
      if (exchangeDir) {
        assert.equal(report.receivedSha256[name], consumed[name].sha256, `archive transfer changed ${name}`);
        consumed[name].receivedSha256 = report.receivedSha256[name];
      }
    }
    const receipt = { ...report, dataDir: dir, tmpDir, launch, lock, exported, consumed };
    if (values.report) await writeFile(values.report, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify(receipt));
  } finally {
    clearTimeout(timeout);
    try { await closeApp?.(); }
    finally { if (appDataDir) await rm(appDataDir, { recursive: true, force: true }); }
  }
}

if (native) {
  await withNativeTestVite(serverConfig, run);
} else {
  const server = await startTestVite(serverConfig);
  try { await run(server); }
  finally { await server.close(); }
}
