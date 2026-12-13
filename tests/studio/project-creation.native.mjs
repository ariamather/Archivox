import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { requireNativeTestBinary, spawnNativeTestApp, withNativeTestVite } from "../support/native-test-host.mjs";
import { viteFsUrl } from "../support/test-host.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const studio = join(root, "apps/studio");
const fixture = viteFsUrl(new URL("./fixtures/project-creation.mjs", import.meta.url));
const binary = requireNativeTestBinary(process.argv[2]);
const output = process.argv[3];
const { promise, resolve, reject } = Promise.withResolvers();
const script = `
  try {
    if (!window.__TAURI__?.core) throw new Error("Native library bridge is unavailable");
    const { exerciseProjectCreation } = await import(${JSON.stringify(fixture)});
    const result = await exerciseProjectCreation({
      agentProjects: await import("/src/agentProjects.ts"),
      storage: await import("/src/storage.ts"),
      library: await import("/src/libraryStorage.ts"),
    });
    const get = args => window.__TAURI__.core.invoke("library_get", args);
    const id = result.concurrent;
    const keys = [{ store: "projects", id }, { store: "workflowRunGuard", id }];
    const stamp = { workflowReadStamp: id };
    const [rows, liveStamp, deletedStamp] = await Promise.all([
      get({ keys }), get(stamp), get({ workflowReadStamp: result.deleted }),
    ]);
    const invalidSelectors = await Promise.allSettled([
      {}, { attachmentRefs: [] }, { ...stamp, keys }, { ...stamp, projectHistory: id },
      { ...stamp, attachmentRefs: [] }, { ...stamp, creationOpId: "same-key" },
    ].map(get));
    await fetch("/result", { method: "POST", body: JSON.stringify({
      result, rows, liveStamp, deletedStamp, invalidSelectors,
    }) });
  } catch (error) {
    await fetch("/result", { method: "POST", body: JSON.stringify({ error: String(error), stack: error?.stack }) });
  }
`;
const serverConfig = { root: studio, configFile: false, logLevel: "error",
  server: { fs: { allow: [root] } },
  plugins: [{ name: "native-project-create-fixture", configureServer({ middlewares }) {
    middlewares.use("/project-creation.mjs", (_request, response) => {
      response.setHeader("Content-Type", "application/javascript");
      response.end(script);
    });
    middlewares.use("/result", async (request, response) => {
      try {
        let body = "";
        for await (const chunk of request) body += chunk;
        const event = JSON.parse(body);
        response.end("OK");
        if (event.error) reject(new Error(JSON.stringify(event)));
        else resolve(event);
      } catch (error) { reject(error); }
    });
    middlewares.use((request, response, next) => {
      if (request.url !== "/") return next();
      response.setHeader("Content-Type", "text/html");
      response.end('<!doctype html><meta charset="utf-8"><title>Native project creation test</title><script type="module" src="/project-creation.mjs"></script>');
    });
  } }],
};
await withNativeTestVite(serverConfig, async (_server, lock) => {
  const tmpDir = await realpath(tmpdir());
  const dir = await mkdtemp(join(tmpDir, "voxel-native-creation-"));
  let app, timeout;
  try {
    const oldPath = join(dir, "projects.sqlite3");
    const old = new DatabaseSync(oldPath);
    try { old.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('development database');"); }
    finally { old.close(); }
    const sentinel = await readFile(oldPath);
    app = await spawnNativeTestApp(binary, dir);
    void app.exited.then(([code, signal]) => reject(new Error(`native process exited (${code ?? signal})`)), reject);
    timeout = setTimeout(() => reject(new Error("native project creation timed out")), 60_000);
    const { result, rows, liveStamp, deletedStamp, invalidSelectors } = await promise;
    assert.equal(rows[0].id, result.concurrent);
    assert.deepEqual(rows, [liveStamp.head, null]);
    assert.deepEqual(liveStamp, { head: rows[0] });
    assert.equal(deletedStamp, null);
    assert.deepEqual(invalidSelectors, Array(6).fill({
      status: "rejected", reason: "请选择一种本机工程库读取方式。",
    }));
    assert.equal(new Set(Object.values(result)).size, 3);
    const current = new DatabaseSync(join(dir, "archivox-2-projects.sqlite3"), { readOnly: true });
    try {
      const contains = current.prepare("SELECT id FROM project_heads WHERE id = ?");
      assert.equal(contains.get(result.concurrent)?.id, result.concurrent);
      assert.equal(contains.get(result.detached)?.id, result.detached);
      assert.equal(contains.get(result.deleted), undefined);
      assert.equal(current.prepare("SELECT COUNT(*) AS count FROM project_creation_receipts").get().count, 3);
      assert.deepEqual(await readFile(oldPath), sentinel);
    } finally { current.close(); }
    const report = { status: "passed", launch: app.launch, tmpDir, lock, result };
    if (output) await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.log("Project creation recovery, conflict, concurrency, archive, deletion and window transitions passed through Tauri SQLite.");
  } finally {
    clearTimeout(timeout);
    try { await app?.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});
