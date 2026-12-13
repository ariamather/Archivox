import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker as Thread } from "node:worker_threads";
import { build } from "../../apps/studio/node_modules/vite/dist/node/index.js";
import { compileWorkflowCandidate, runWorkflowCandidateWithDiagnostics, runWorkflowCandidateWorker } from "../../apps/studio/src/agentProgramsV2.ts";
import { runProgramUploadWorker } from "../../apps/studio/src/agentProgramsWorker.ts";

const projectBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } };
const request = { code: 'voxel.block(1,1,1,"minecraft:stone")', seed: 5, nodeId: "build.whole", phase: "whole", engine: "scoped_v2",
  partId: "room", guideId: "room-guide", projectId: "sample", baseMarker: "base", baseGeneration: 0,
  scope: { blocks: [], writeRange: null, size: { width: 4, height: 4, length: 4 }, projectBounds },
  scene: { guides: [{ guideId: "room-guide", name: "Test room", kind: "mass", boxes: [projectBounds] }], ownership: [] } };

const upload = JSON.stringify({ format: "gmv1", palette: ["minecraft:glass"], parts: ["Imported"], runs: [[0, 0, 0, 1, 0, 0]] });

test("one Vite production worker compiles with real QuickJS WASM and decodes GMV1 without loading WASM", async () => {
  const root = await mkdtemp(join(tmpdir(), "voxel-workflow-engine-"));
  const workerThreads = new Set();
  const savedWorker = globalThis.Worker;
  const workerBoot = join(root, "worker-boot.mjs");
  try {
    const src = fileURLToPath(new URL("../../apps/studio/src/agentProgramsV2.ts", import.meta.url));
    const workerClient = fileURLToPath(new URL("../../apps/studio/src/agentProgramsWorker.ts", import.meta.url));
    const input = join(root, "main.mjs");
    await writeFile(input, `export { runWorkflowCandidateWorker, runWorkflowCandidateWithDiagnostics } from ${JSON.stringify(src)};
      export { runProgramUploadWorker } from ${JSON.stringify(workerClient)};`);
    const outDir = join(root, "out");
    await build({
      root, configFile: false, base: "./", logLevel: "error", worker: { format: "es" },
      build: { outDir, minify: true, rollupOptions: { input, preserveEntrySignatures: "strict", output: { entryFileNames: "main.mjs" } } },
    });
    const emitted = await readdir(join(outDir, "assets"));
    assert.equal(emitted.filter(name => name.endsWith(".wasm")).length, 1, emitted.join(", "));
    const [workerName, ...extraWorkers] = emitted.filter(name => /^agentPrograms(?:V2)?\.worker-.*\.js$/u.test(name));
    assert.match(workerName, /^agentPrograms\.worker-/u);
    assert.deepEqual(extraWorkers, []);
    // Adapt only the Worker messaging and file transport. The production JS and WASM run as emitted.
    await writeFile(workerBoot, `
      import { parentPort, workerData } from "node:worker_threads";
      import { readFile } from "node:fs/promises";
      globalThis.self = globalThis;
      globalThis.location = new URL(workerData);
      globalThis.postMessage = reply => parentPort.postMessage(reply);
      const nativeFetch = globalThis.fetch;
      globalThis.fetch = async (value, options) => {
        const url = new URL(value instanceof Request ? value.url : value, location);
        if (url.protocol !== "file:") return nativeFetch(value, options);
        parentPort.postMessage({ wasmFetch: url.href });
        return new Response(await readFile(url), { headers: { "Content-Type": "application/wasm" } });
      };
      await import(workerData);
      parentPort.on("message", data => globalThis.onmessage({ data }));
    `);
    let terminated = 0;
    let posted = 0;
    const wasmFiles = [], workerUrls = new Set();
    let activeWorker;
    globalThis.Worker = class {
      constructor(url) {
        activeWorker = this;
        this.wasmRequested = Promise.withResolvers();
        workerUrls.add(url.href);
        this.thread = new Thread(workerBoot, { workerData: url.href });
        workerThreads.add(this.thread);
        this.thread.on("message", data => {
          if (data.wasmFetch) { wasmFiles.push(data.wasmFetch); this.wasmRequested.resolve(); }
          else this.onmessage?.({ data });
        });
        this.thread.on("error", error => this.onerror?.(error));
        this.thread.on("messageerror", error => this.onmessageerror?.(error));
      }
      postMessage(message) {
        posted++;
        this.thread.postMessage(message);
      }
      terminate() {
        terminated++;
        void this.thread.terminate();
      }
    };
    const { runWorkflowCandidateWorker: compile, runWorkflowCandidateWithDiagnostics: diagnose,
      runProgramUploadWorker: decode } = await import(pathToFileURL(join(outDir, "main.mjs")).href);
    const imported = await decode(gzipSync(upload).toString("base64"), "merge", request.scope);
    assert.deepEqual(imported.changes, [{ x: 0, y: 0, z: 0, state: "minecraft:glass" }]);
    assert.equal(terminated, 1);
    assert.deepEqual(wasmFiles, []);
    const noise = { ...request, code: 'for(let x=0;x<4;x++) voxel.block(x,0,0,voxel.noise(x,-0.5,2.25)<0.5?"minecraft:glass":"minecraft:stone")' };
    assert.deepEqual(await compile(noise), await compileWorkflowCandidate(noise));
    assert.equal(new URL(wasmFiles[0]).pathname.split("/").at(-1), emitted.find(name => name.endsWith(".wasm")));
    const { candidate, diagnostics } = await diagnose(request);
    assert.deepEqual(candidate.changes, [{ x: 1, y: 1, z: 1, state: "minecraft:stone" }]);
    assert.equal(diagnostics.writes, 1);
    assert.equal(terminated, 3);
    const controller = new AbortController();
    const waiting = compile({ ...request, code: "for (;;) {}" }, controller.signal);
    assert.equal(posted, 4);
    await Promise.race([activeWorker.wasmRequested.promise, waiting]);
    controller.abort(new Error("stop workflow"));
    await assert.rejects(waiting, /stop workflow/);
    assert.equal(terminated, 4);

    const origin = candidate.changes[0];
    const overlay = { ...request, partId: "facade", scope: { ...request.scope, blocks: [origin],
      blockCatalog: { "create:copycat_panel": { states: { facing: ["north", "east", "south", "west"] }, defaults: { facing: "north" } } } },
      scene: { ...request.scene, ownership: candidate.ownership } };
    const top = await compile({ ...overlay, code:
      'voxel.scope({min:{x:0,y:0,z:0},max:{x:3,y:3,z:3}},{priority:2},()=>voxel.template(1,1,1,' +
      '{state:"create:copycat_panel",cells:{material:{material:"minecraft:stone"}}}))' });
    const [panel] = top.changes;
    const release = { ...request, code: "voxel.clearOwn(1,1,1)", scope: { ...overlay.scope, blocks: [panel] },
      scene: { ...overlay.scene, ownership: top.ownership } };
    const cleared = await compile(release);
    assert.deepEqual(cleared.changes, []);
    assert.deepEqual(cleared.ownership.find(part => part.partId === "facade").spans[0].under, [{ state: "minecraft:air" }]);
    const altered = { ...panel, entity: panel.entity.slice() };
    altered.entity[0] ^= 1;
    await assert.rejects(compile({ ...release, replacePart: true,
      scope: { ...release.scope, blocks: [altered] } }), /external edit/);
    assert.deepEqual([...workerUrls].map(url => new URL(url).pathname.split("/").at(-1)), [workerName]);
    assert.equal(terminated, posted);
  } finally {
    if (savedWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = savedWorker;
    await Promise.all([...workerThreads].map(worker => worker.terminate()));
    await rm(root, { recursive: true, force: true });
  }
});

test("the shared Worker client settles once and removes timers and listeners on every exit", async t => {
  const workers = [];
  let postFailure;
  t.mock.method(globalThis, "setTimeout", (callback, delay) => ({ callback, delay }));
  const clear = t.mock.method(globalThis, "clearTimeout", () => {});
  const savedWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  t.after(() => savedWorker ? Object.defineProperty(globalThis, "Worker", savedWorker) : delete globalThis.Worker);
  globalThis.Worker = class {
    constructor(url, options) { Object.assign(this, { url, options }); workers.push(this); }
    postMessage(data) { this.request = data; if (postFailure) throw postFailure; }
    terminate() { this.terminations = (this.terminations ?? 0) + 1; }
  };
  const reply = { kind: "compile", candidate: { nodeId: request.nodeId, changes: [] }, diagnostics: { writes: 0 } };
  const stop = new Error("already aborted");
  const preAborted = AbortSignal.abort(stop);
  await assert.rejects(runWorkflowCandidateWorker(request, preAborted), error => error === stop);
  await assert.rejects(runProgramUploadWorker(upload, "merge", request.scope, preAborted), error => error === stop);
  assert.equal(workers.length, 0);

  const cases = [
    ["error", worker => worker.onerror({ message: "worker start failed" }), /worker start failed/],
    ["messageerror", worker => worker.onmessageerror({}), /unreadable candidate/],
    ["wrong kind", worker => worker.onmessage({ data: { kind: "upload", candidate: {} } }), /wrong reply kind/],
    ["wrong instance", worker => worker.onmessage({ data: { ...reply, candidate: { nodeId: "build.shell" } } }), /another instance/],
    ["worker compile error", worker => worker.onmessage({ data: { kind: "compile", error: "invalid construction" } }), /invalid construction/],
    ["malformed reply", worker => worker.onmessage({ data: null }), /wrong reply kind/],
    ["timeout", (_, timer) => timer.callback(), /timed out/],
  ];
  for (const [name, fail, expected] of cases) {
    const controller = new AbortController();
    const add = t.mock.method(controller.signal, "addEventListener");
    const remove = t.mock.method(controller.signal, "removeEventListener");
    const pending = runWorkflowCandidateWithDiagnostics(request, controller.signal);
    const worker = workers.at(-1);
    const timer = setTimeout.mock.calls.at(-1).result;
    const late = worker.onmessage;
    assert.equal(timer.delay, 8000);
    fail(worker, timer);
    await assert.rejects(pending, expected, name);
    late({ data: reply });
    controller.abort();
    assertTerminated(worker, timer);
    assert.equal(remove.mock.callCount(), 1, name);
    assert.deepEqual(remove.mock.calls[0].arguments, ["abort", add.mock.calls[0].arguments[1]], name);

    const retry = runWorkflowCandidateWorker(request);
    workers.at(-1).onmessage({ data: reply });
    assert.deepEqual(await retry, reply.candidate);
    assertTerminated(workers.at(-1), setTimeout.mock.calls.at(-1).result);
  }

  postFailure = new DOMException("data clone failed", "DataCloneError");
  await assert.rejects(runWorkflowCandidateWorker(request), error => error === postFailure);
  assertTerminated(workers.at(-1), setTimeout.mock.calls.at(-1).result);
  postFailure = undefined;

  const controller = new AbortController();
  const pending = runProgramUploadWorker(upload, "merge", request.scope, controller.signal);
  const timer = setTimeout.mock.calls.at(-1).result;
  assert.equal(timer.delay, 90_000);
  assert.equal(workers.at(-1).request.kind, "upload");
  controller.abort(stop);
  await assert.rejects(pending, error => error === stop);
  assertTerminated(workers.at(-1), timer);
  const retry = runProgramUploadWorker(upload, "merge", request.scope);
  const uploaded = { changes: [], parts: [], writes: 0 };
  workers.at(-1).onmessage({ data: { kind: "upload", candidate: uploaded } });
  assert.deepEqual(await retry, uploaded);
  assertTerminated(workers.at(-1), setTimeout.mock.calls.at(-1).result);
  assert.ok(workers.every(worker => worker.options.type === "module" && worker.url.pathname.endsWith("/agentPrograms.worker.ts")));

  function assertTerminated(worker, timer) {
    assert.equal(worker.terminations, 1);
    assert.deepEqual([worker.onmessage, worker.onerror, worker.onmessageerror], [null, null, null]);
    assert.equal(clear.mock.calls.filter(({ arguments: [handle] }) => handle === timer).length, 1);
  }
});
