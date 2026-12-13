import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const core = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));

function replaceOnce(code, find, replacement) {
  assert.equal(code.split(find).length, 2, "Missing production probe point: " + find);
  return code.replace(find, replacement);
}

function viewportProbe() {
  return {
    name: "app-viewport-projection-probe",
    enforce: "pre",
    configureServer({ middlewares }) {
      middlewares.use("/viewport-seed", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Viewport fixture</title>");
      });
    },
    transform(code, id) {
      if (id.endsWith("/packages/core/src/scenePageIndex.ts")) {
        const scan = "for (const page of index.#allPages()) page.forEachBlock(guardedVisit(visit));";
        return replaceOnce(code, scan, `
          if (typeof window !== "undefined" && window.viewportProbe?.countScans) window.viewportProbe.fullScans++;
          ${scan}`);
      }
      if (!id.endsWith("/src/App.tsx")) return;
      // Supply candidate deltas at the workflow-to-editor boundary and suspend after projection.
      // App, session, circuit, renderer, and commit effects all run through their production paths.
      const declaration = "export function App() {";
      const candidate = "const candidateChanges = workflow.stage.candidateChanges;";
      const render = "return <WorkbenchFrame header={header}";
      return 'import { Suspense } from "react";\n' + replaceOnce(
        replaceOnce(replaceOnce(code, declaration, `function ViewportApp() {
          const [frame, show] = useState({ id: "base" });
          const probe = window.viewportProbe;`),
        candidate, "const candidateChanges = frame.changes ?? workflow.stage.candidateChanges;"),
        render, `
          useLayoutEffect(() => {
            probe.committed = { id: frame.id, session: projectSession,
              workspace: { session: projectSession, tools: agent.tools, model: agent.model, runWorkflowTool: workflow.agent.call },
              capture: editor.viewport.agentCapture, scene: viewportScene, circuit, build: agent.model?.buildContext,
              readBuild: () => agent.readBuild(projectSession), readEdit: () => agent.tools.read(projectSession) };
            probe.show = show;
          });
          if (frame.suspend) {
            probe.suspended = frame.id;
            throw probe.pending;
          }
          ${render}`)
        + '\nexport function App() { return <Suspense fallback={null}><ViewportApp /></Suspense>; }';
    },
  };
}

test("App candidate and circuit overlays survive interrupted renders and refresh only changed pages", { timeout: 120_000 }, async t => {
  const server = await startTestVite({ logLevel: "error", plugins: [viewportProbe()] });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base + "/viewport-seed");
  await page.evaluate(async core => {
    const { SceneHistory } = await import(core);
    const { createProject } = await import("/src/storage.ts");
    const blocks = Array.from({ length: 48 * 16 * 16 }, (_, index) => ({
      x: index % 48, y: Math.floor(index / (48 * 16)), z: Math.floor(index / 48) % 16, state: "minecraft:stone",
    }));
    blocks[34 + 2 * 48 + 2 * 48 * 16].state = "minecraft:lever[face=floor,facing=north,powered=false]";
    await createProject({ id: "candidate-pages", title: "候选预览工程", updated: 1,
      size: { width: 48, height: 16, length: 16 }, snapshot: new SceneHistory(blocks).exportSnapshot() });
    localStorage.setItem("voxel:last-project", "candidate-pages");
  }, core);
  await page.addInitScript(() => {
    window.viewportProbe = { fullScans: 0, pending: new Promise(() => {}) };
  });
  await page.goto(base + "/?perf=1");
  const presented = () => page.waitForFunction(() => {
    const revision = window.viewportProbe.committed?.scene.query.token.blockRevision;
    return window.__VS_PERF_DATA__?.snapshot().events.some(event => event.projectId === "candidate-pages" &&
      event.name === "scenePresented" && event.renderTarget === "viewport" && event.blockRevision === revision &&
      event.geometryReady && event.clipReady && event.materialReady && event.shadowReady);
  });
  await presented();
  const change = (x, state) => ({ x, y: 2, z: 2, state: "minecraft:" + state });
  const show = (id, changes, suspend = false) => page.evaluate(async frame => {
    const { startTransition } = (await import("/@id/react")).default;
    const { flushSync } = (await import("/@id/react-dom")).default;
    const probe = window.viewportProbe;
    const publish = () => probe.show(frame);
    if (frame.suspend) startTransition(publish);
    else flushSync(publish);
  }, { id, changes, suspend });
  await page.evaluate(async () => {
    const probe = window.viewportProbe;
    const { session } = probe.committed;
    const { relayDispatch } = await import("/src/agent/router/dispatch.ts");
    const controller = new AbortController();
    const relay = { id: "viewport-reader", binding: { session, projectId: "candidate-pages" }, controller };
    const send = relayDispatch({ mounted: () => true, providerOwner: "board", providerSignal: () => undefined,
      readRelay: () => relay, readLatest: () => probe.committed.workspace }, {}, relay.id);
    probe.play = async kind => {
      const { guards } = await send("scene_state", {}, controller.signal);
      return send("domain_call", { domain: "navigation", action: "play_tour",
        args: { guards, opId: crypto.randomUUID(), kind, seconds: 60 } }, controller.signal);
    };
    probe.viewport = async () => {
      const { revision } = await send("scene_state", {}, controller.signal);
      const events = () => window.__VS_PERF_DATA__.snapshot().events;
      const start = events().length;
      const result = await send("scene_render", { source: "viewport", revision }, controller.signal);
      const frame = await probe.committed.capture.current();
      const bytes = await frame.blob.arrayBuffer();
      const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(".");
      return { published: await digest(Uint8Array.fromBase64(result.image.data)), displayed: await digest(bytes),
        section: result.section, maxLayer: result.maxLayer, displayedSection: frame.frame.section,
        pose: result.cameraPose, displayedPose: frame.frame.cameraPose,
        detached: events().slice(start).some(event => event.name === "scenePresented" && event.renderTarget === "capture") };
    };
  });
  const baseViewport = await page.evaluate(() => window.viewportProbe.viewport());
  const direct = await page.evaluate(async () => {
    const { workspace, session } = viewportProbe.committed;
    const frame = await workspace.tools.readView(session, "top");
    return [frame.generation, frame.image.mimeType];
  });
  assert.deepEqual(direct, [1, "image/jpeg"]);
  assert.equal(baseViewport.detached, false);
  assert.equal(baseViewport.published, baseViewport.displayed);
  await show("visible-preview", Array.from({ length: 48 * 16 }, (_, index) =>
    ({ x: index % 48, y: 15, z: Math.floor(index / 48), state: "minecraft:red_wool" })));
  await presented();
  const previewViewport = await page.evaluate(() => window.viewportProbe.viewport());
  assert.equal(previewViewport.detached, true);
  assert.deepEqual(previewViewport.pose, baseViewport.pose);
  assert.notEqual(previewViewport.displayed, baseViewport.displayed);
  assert.equal(previewViewport.published, baseViewport.published);
  await show("restore-base");
  await presented();
  for (const kind of ["cutaway", "reveal"]) {
    assert.equal((await page.evaluate(kind => viewportProbe.play(kind), kind)).status, "playing");
    await page.getByRole("button", { name: "暂停导览" }).click();
    // Seek with the tour paused so scene_render and the independent readback see the same camera.
    await page.getByRole("slider", { name: "导览播放进度" }).click();
    const live = await page.evaluate(() => viewportProbe.viewport());
    assert.ok(kind === "cutaway" ? live.displayedSection.max.x < 47 : live.displayedSection.max.y < 15);
    assert.deepEqual(live.section, { from: live.displayedSection.min, to: live.displayedSection.max });
    assert.equal(live.maxLayer, live.displayedSection.max.y);
    assert.deepEqual(live.pose, live.displayedPose);
    assert.equal(live.detached, false);
    assert.equal(live.published, live.displayed);
    await show(kind + "-preview", Array.from({ length: 48 * 16 }, (_, i) =>
      ({ x: i % 48, y: live.maxLayer, z: Math.floor(i / 48), state: "minecraft:red_wool" })));
    await presented();
    const detached = await page.evaluate(() => viewportProbe.viewport());
    assert.equal(detached.detached, true);
    assert.deepEqual(detached.section, live.section);
    assert.equal(detached.maxLayer, live.maxLayer);
    assert.deepEqual(detached.pose, live.pose);
    assert.notEqual(detached.displayed, live.displayed);
    assert.equal(detached.published, live.published);
    t.diagnostic(JSON.stringify({ tour: kind, section: live.section, maxLayer: live.maxLayer }));
    await page.getByRole("button", { name: "停止导览" }).click();
    await show(kind + "-restore-base");
    await presented();
  }
  await page.evaluate(() => { window.viewportProbe.countScans = true; });
  await show("first", [change(2, "gold_block")]);
  await presented();
  await page.evaluate(() => { window.viewportProbe.previous = window.viewportProbe.committed.scene; });
  await show("abandoned-candidate", [change(2, "diamond_block"), change(18, "red_wool")], true);
  await page.waitForFunction(() => window.viewportProbe.suspended === "abandoned-candidate");
  assert.deepEqual(await page.evaluate(() => {
    const { previous, committed } = window.viewportProbe;
    const { build } = committed;
    const fromConfirmedRead = committed.readBuild();
    for (const snapshot of [build, fromConfirmedRead]) {
      const dto = structuredClone({ ...snapshot });
      if (Object.hasOwn(dto, "blocks") || Object.hasOwn(dto, "query") ||
          Object.getOwnPropertyDescriptor(snapshot, "blocks")?.enumerable !== false ||
          typeof Object.getOwnPropertyDescriptor(snapshot, "blocks")?.get !== "function" ||
          Object.getOwnPropertyDescriptor(snapshot, "query")?.enumerable !== false) {
        throw new Error("The Agent context leaked borrowed scene data into a DTO");
      }
    }
    const edit = committed.readEdit();
    if (build.query !== fromConfirmedRead.query || build.query.blockAt(2, 2, 2).state !== "minecraft:stone" ||
        edit.generation !== build.revision || edit.scene.blockAt({ x: 2, y: 2, z: 2 }).state !== "minecraft:stone") {
      throw new Error("The Agent context used the candidate viewport scene");
    }
    return [committed.id, previous.query.blockAt(2, 2, 2).state, previous.query.blockAt(18, 2, 2).state,
      previous.query.pageAt(0, 0, 0).nonEmptyCount];
  }), ["first", "minecraft:gold_block", "minecraft:stone", 4096]);

  await show("next", [change(2, "emerald_block")]);
  await presented();
  assert.deepEqual(await page.evaluate(() => {
    const { previous, committed } = window.viewportProbe;
    const { scene } = committed;
    const effects = scene.effectsSince(previous);
    const meshes = window.__VS_PERF_DATA__.snapshot().events.filter(event => event.name === "chunkMeshBuild" &&
      event.blockRevision === scene.query.token.blockRevision).map(event => event.chunkKey);
    return { cells: effects.cells.map(cell => cell.position), pages: effects.dirtyPages, meshes,
      cellsAfter: [scene.query.blockAt(2, 2, 2).state, scene.query.blockAt(18, 2, 2).state] };
  }), { cells: [{ x: 2, y: 2, z: 2 }], pages: ["0,0,0"], meshes: ["0,0,0"],
    cellsAfter: ["minecraft:emerald_block", "minecraft:stone"] });

  await show("circuit");
  await page.evaluate(async () => {
    const { circuit } = window.viewportProbe.committed;
    await circuit.command({ action: "pause" });
    await circuit.command({ action: "use", cell: { x: 34, y: 2, z: 2 } });
  });
  await page.waitForFunction(() => /powered=true/.test(window.viewportProbe.committed.scene.query.blockAt(34, 2, 2).state));
  await presented();
  await page.evaluate(() => { window.viewportProbe.previous = window.viewportProbe.committed.scene; });
  await show("abandoned-over-circuit", [change(34, "diamond_block")], true);
  await page.waitForFunction(() => window.viewportProbe.suspended === "abandoned-over-circuit");
  assert.match(await page.evaluate(() => window.viewportProbe.previous.query.blockAt(34, 2, 2).state), /powered=true/);
  await show("circuit-restored");
  assert.deepEqual(await page.evaluate(() => {
    const probe = window.viewportProbe;
    return { sameCircuitScene: probe.previous === probe.committed.scene, fullScans: probe.fullScans,
      materialized: window.__VS_PERF_DATA__.snapshot().counters.sceneBlocksMaterialized ?? 0 };
  }), { sameCircuitScene: true, fullScans: 0, materialized: 0 });
  assert.deepEqual(errors, []);
});
