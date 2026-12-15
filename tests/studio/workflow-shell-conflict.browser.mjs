import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createTemplateGraph, plannedImportedGraph } from "./workflow-semantic-fixtures.mjs";
import { newWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { localWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const binding = { candidateId: "interior-1", baseMarker: "imported-wall", baseGeneration: 4, diffDigest: "opening-1" };

// Read the actual projected surfaces independently of camera labels and DOM counters.
function amberPixels(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
  function amber(x, y) {
    const i = 4 * (y * width + x);
    return data[i] > 225 && data[i + 1] > 130 && data[i + 1] < 180 && data[i + 2] < 35 &&
      data[i + 3] > 100 && data[i + 3] < 180;
  }
  let left = width, right = 0, top = height, bottom = 0, count = 0, sample;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!amber(x, y)) continue;
    if (!sample && amber(x + 2, y + 2)) sample = { u: (x + 0.5) / width, v: (y + 0.5) / height };
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y); count++;
  }
  const corners = [0.25, 0.75].flatMap(v => [0.25, 0.75].map(u =>
    amber(Math.round(left + (right - left) * u), Math.round(top + (bottom - top) * v))));
  return { count, corners, sample, centerX: (left + right) / (2 * width), centerY: (top + bottom) / (2 * height) };
}

async function checkSource(browser, server) {
  const fixture = newWorkflowRun("renovation", binding.baseMarker, "standard", 9,
    { graph: createTemplateGraph("imported_fitout") });
  const workflowPalette = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowPalette.ts", import.meta.url));
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/shell-review.html", route => route.fulfill({ contentType: "text/html",
    body: '<style>body{margin:0}#workflow-board{height:98vh}</style><main id="review"></main><script type="module" src="/shell-probe.mjs"></script>' }));
  await page.route("**/shell-probe.mjs", route => route.fulfill({ contentType: "text/javascript", body: `
    import React from "/@id/react";
    import ReactDOM from "/@id/react-dom/client";
    import { WorkflowBoard } from "/src/workflow/WorkflowBoard.tsx";
    import { workflowSeedFor } from "/src/workflowBoardModel.ts";
    import { workflowCatalogFingerprint } from ${JSON.stringify(workflowPalette)};
    import { workflowInspectionResourceFingerprint } from "/src/workflowInspectionWorker.ts";
    import { arrayPageScene } from "/src/projectSceneProjection.ts";
    const root = ReactDOM.createRoot(document.querySelector("#review")), h = React.createElement;
    const binding = ${JSON.stringify(binding)}, projectId = "renovation", engine = "scoped_v2";
    const position = (x,y,z) => ({x,y,z});
    const cluster = (id,min,max,cellCount,touchesEntity) => ({id,bounds:{min,max},cellCount,sampleCoord:min,touchesEntity});
    const clusters = [cluster("wall",position(2,1,3),position(3,1,4),3,false),
      cluster("window",position(13,3,10),position(13,3,10),1,true)];
    const cell = (position,clusterId) => ({position,clusterId,partId:"inside",before:"minecraft:stone",after:"minecraft:air"});
    const cells = [cell(position(2,1,3),"wall"),cell(position(3,1,3),"wall"),cell(position(2,1,4),"wall"),
      {...cell(position(13,3,10),"window"),entityHash:"entity"}];
    const diff = {...binding, shellSource:"imported_shell", clusters, cells};
    const base = cells.map(({position}) => ({...position,state:"minecraft:stone"}));
    for (let x=0; x<20; x++) for (let z=0; z<20; z++) base.push({x,y:0,z,state:"minecraft:blue_wool"});
    const source = {scene:arrayPageScene(base),size:{width:20,height:7,length:20},blockPreviews:new Map()};
    const bulk = {...diff,diffDigest:"floor-opening",cells:Array.from({length:257},(_,i)=>
      cell(position(i%16,0,Math.floor(i/16)),"floor")),clusters:[cluster("floor",position(0,0,0),position(15,0,16),257,false)]};
    const seed = workflowSeedFor("imported_fitout");
    const initialRow = ${JSON.stringify(fixture)};
    const initial = { ...initialRow.run, projectId, baseMarker: binding.baseMarker, runVersion: 9 };
    const catalogHash = await workflowCatalogFingerprint();
    const resourceFingerprint = await workflowInspectionResourceFingerprint(source.blockPreviews, undefined, catalogHash);
    for (const node of Object.values(initial.nodes)) {
      if (node.enabled) { node.status = "succeeded"; node.attempt = 1; }
    }
    initial.nodes["review.interior"].status = "awaiting_review";
    const guards = () => ({expectedProjectId:projectId,expectedRevision:4,expectedContextRevision:7});
    window.calls = [];
    window.renderReview = (options = {}) => {
      const candidate = {...binding,projectId,engine,catalogHash,nodeId:"build.interior",ownership:[],affectedPartIds:["inside"],changes:[],
        summary:{added:0,removed:4,replaced:0},shellConflictDiff:options.clean ? undefined : options.bulk ? bulk : diff};
      const report = {nodeId:"review.interior",candidateId:options.reportId ?? binding.candidateId,issues:[],views:[],counts:{},
        coverage:{complete:true,visited:32},resourceFingerprint:options.resources ?? resourceFingerprint};
      const run = {...initial,runId:"run",currentInstance:"review.interior",shellSource:"imported_shell",
        artifacts:{"build.interior":{nodeId:"build.interior",candidate},"review.interior":{nodeId:"review.interior",report}},
        shellDiffApproval:options.approval};
      const call = async (name,args,actor) => { window.calls.push({name,args,actor}); return {run}; };
      const noop = () => {};
      root.render(h(WorkflowBoard, {
        snapshot: {
          head: { projectId, generation: options.revision ?? 4, marker: binding.baseMarker },
          read: { status: "ready", row: { ...initialRow, id: projectId, run, execution: { generation: binding.baseGeneration } } },
          stale: !!options.stale, blocked: !!options.busy, setup: { seed, nonempty: true },
          scene: { guides: [], ownership: [] }, floor: source,
        },
        actions: { call, guards, canReadApprovedViews: () => false, setSeed: noop, reload: noop, archive: async () => {} },
        stage: {
          open: true, split: false, selection: { request: 0 }, visibility: { guides: true, permits: true, candidate: true },
          setVisible: noop, select: noop, showDraft: noop, setSplit: noop, showBuilding: noop, close: noop,
        },
      }));
    };
    window.renderReview({clean:true});
  ` }));
  await page.goto("http://127.0.0.1:" + server.httpServer.address().port + "/shell-review.html");
  const drawer = page.getByRole("region", { name: "节点审图抽屉" });
  const bar = drawer.getByRole("region", { name: "外壳改动确认" });
  const gate = page.locator('[data-graph-node="review.interior"]');
  await button(page, "适应画布").click();
  await gate.getByRole("heading").click();
  await expect(drawer).toBeVisible();
  await expect(bar).toHaveCount(0);
  const render = options => page.evaluate(options => window.renderReview(options), options);
  await button(drawer, "收起审图").click();
  await render({});
  await expect(button(gate, "批准")).toBeDisabled();
  await button(gate, "审查外壳改动").click();
  assert.equal(await bar.evaluate(element => element === element.parentElement.firstElementChild), true);
  await expect(bar).toContainText("2 处（共 4 格）");
  await expect(bar).toContainText("方块实体 NBT");
  const approve = button(bar, "批准这 2 处改动"), reject = button(bar, "拒绝并让 Agent 绕开外壳");
  const section = button(bar, "查看剖面/定位");
  for (const options of [{ busy: true }, { stale: true }, { revision: 5 }, { reportId: "previous" }, { resources: "expired" }]) {
    await render(options);
    for (const control of [section, approve, reject]) await expect(control).toBeDisabled();
  }
  await render({});
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource")
    .some(({ name }) => name.includes("WorkflowShellSection") || /\/three(?:\.js|\/)/.test(new URL(name).pathname))), false);
  await section.click();
  const dialog = page.getByRole("dialog", { name: "外壳改动剖面" });
  const overlay = dialog.locator("canvas.workflow-guide-canvas");
  const pixels = () => overlay.evaluate(amberPixels);
  await expect(overlay).toBeVisible();
  await expect.poll(async () => (await pixels()).count).toBeGreaterThan(50);
  const { sample } = await pixels(), frame = await overlay.boundingBox();
  await page.mouse.click(frame.x + frame.width * sample.u, frame.y + frame.height * sample.v);
  await expect(dialog).toContainText(/第 [12] 处 · [13] 格/);
  await button(dialog, "全部 2 处").click();
  await button(dialog, "定位第一处").click();
  await expect(dialog).toContainText("第 1 处 · 3 格 · (2, 1, 3)");
  await button(dialog, "顶视图").click();
  // A 2x2 bounding box would paint the fourth quadrant. The real L only fills three.
  await expect.poll(async () => (await pixels()).corners.filter(Boolean).length).toBe(3);
  const screenshot = await dialog.locator(".build-surface").screenshot();
  const blueFloor = await page.evaluate(async png => {
    const image = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
    const ctx = new OffscreenCanvas(96, 96).getContext("2d");
    ctx.drawImage(image, 0, 0, 96, 96);
    image.close();
    const { data } = ctx.getImageData(0, 0, 96, 96);
    let blue = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 2] > 1.4 * Math.max(data[i], data[i + 1])) blue++;
    return blue;
  }, screenshot.toString("base64"));
  assert.ok(blueFloor > 250, "the projected changes are drawn in the blue wool building");
  await button(dialog, "下一处").click();
  await expect(dialog).toContainText("第 2 处 · 1 格 · (13, 3, 10) · 含 NBT");
  await expect.poll(async () => {
    const { count, centerX, centerY } = await pixels();
    return count > 350 && Math.abs(centerX - 0.5) < 0.08 && Math.abs(centerY - 0.5) < 0.08;
  }).toBe(true);
  await dialog.getByRole("slider", { name: "剖切上限 Y" }).press("Home");
  await expect.poll(async () => (await pixels()).count).toBe(0);
  await dialog.getByRole("slider", { name: "剖切上限 Y" }).press("End");
  await expect.poll(async () => (await pixels()).count).toBeGreaterThan(350);
  await button(dialog, "关闭剖面").click();
  await expect(dialog).toHaveCount(0);
  await reject.click();
  await approve.click();
  const calls = await page.evaluate(() => window.calls);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].args.opId, calls[1].args.opId);
  for (const [i, { name, args, actor }] of calls.entries()) {
    const { opId, ...request } = args;
    assert.ok(opId);
    assert.equal(name, "workflow.step");
    assert.equal(actor, "user");
    assert.deepEqual(request, { nodeId: "review.interior", action: "configure", runId: "run", expectedRunVersion: 9,
      expectedProjectId: "renovation", expectedRevision: 4, expectedContextRevision: 7,
      input: { ...binding, operation: ["rejectShellDiff", "approveShellDiff"][i] } });
  }
  await render({ approval: { ...binding, opId: "approved" } });
  await expect(bar).toContainText("已批准外壳改动");
  await expect(approve).toHaveCount(0);
  await expect(button(gate, "批准")).toBeEnabled();
  await render({ approval: { ...binding, opId: "approved", diffDigest: "previous" } });
  await expect(approve).toBeEnabled();
  await render({ bulk: true });
  await expect(bar).toContainText("1 处（共 257 格）");
  await expect(bar).not.toContainText("NBT");
  await section.click();
  await expect(dialog).toContainText("第 1–256 格，共 257 格");
  await button(dialog, "下一组").click();
  await expect(dialog).toContainText("第 257–257 格，共 257 格");
  await expect.poll(async () => (await pixels()).count).toBeGreaterThan(350);
  await expect(button(dialog, "下一组")).toBeDisabled();
  await render({ bulk: true, busy: true });
  await expect(dialog).toHaveCount(0);
  await render({ clean: true });
  await expect(bar).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log("review.interior amber cell surfaces, cluster focus, section clipping, stale guards, NBT and both guarded configure decisions passed.");

  const preview = await page.evaluate(async ({ run: initial }) => {
    const [{ default: React }, { default: ReactDOM }, { default: { flushSync } }, { arrayPageScene }, { useWorkflowStage },
      { useViewportScene }] = await Promise.all([
      import("/@id/react"), import("/@id/react-dom/client"), import("/@id/react-dom"), import("/src/projectSceneProjection.ts"),
      import("/src/workflow/useWorkflowStage.ts"), import("/src/editor/viewportModel.ts"),
    ]);
    const block = state => ({ x: 1, y: 1, z: 1, state: "minecraft:" + state });
    const history = arrayPageScene([block("stone")],
      { projectId: "preview", confirmedGeneration: 4, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 });
    const nodes = Object.fromEntries(Object.entries(initial.nodes).map(([id, node]) => [id,
      { ...node, status: id === "review.interior" ? "awaiting_review" : "succeeded" }]));
    const run = state => ({ ...initial, nodes, currentInstance: "review.interior",
      artifacts: { "build.interior": { nodeId: "build.interior", candidate: { nodeId: "build.interior", candidateId: state, baseGeneration: 4,
        ownership: [], affectedPartIds: [], changes: [block(state)] } } } });
    const first = run("oak_planks"), interrupted = run("bricks"), next = run("gold_block");
    const scene = { guides: [], ownership: [] };
    const intents = { enter3D() {}, focus() {} };
    const never = new Promise(() => {});
    let committed, attempted = false;
    function Probe({ run, suspend }) {
      const stage = useWorkflowStage({ generation: 4, scene, run, stale: false, intents, isCurrent: () => true });
      const previewScene = useViewportScene("session", history, stage.candidateChanges);
      React.useLayoutEffect(() => { committed = { stage, previewScene }; });
      if (suspend) { attempted = true; throw never; }
      return null;
    }
    const node = document.createElement("div");
    document.body.append(node);
    const root = ReactDOM.createRoot(node);
    const render = (run, suspend = false) => root.render(React.createElement(React.StrictMode, null,
      React.createElement(React.Suspense, null, React.createElement(Probe, { run, suspend }))));
    try {
      flushSync(() => render(first));
      flushSync(() => { committed.stage.openBoard(); committed.stage.link.setVisible("candidate", true); });
      const drawn = committed.previewScene;
      const initialBlock = drawn?.query.blockAt(1, 1, 1)?.state;
      React.startTransition(() => render(interrupted, true));
      const deadline = performance.now() + 5000;
      while (!attempted) {
        if (performance.now() > deadline) throw new Error("The candidate transition did not render");
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const retained = drawn?.query.blockAt(1, 1, 1)?.state;
      flushSync(() => render(next));
      const { previewScene } = committed;
      return { initialBlock, retained, nextBlock: previewScene?.query.blockAt(1, 1, 1)?.state,
        previousBlock: drawn.query.blockAt(1, 1, 1)?.state, patchMode: previewScene?.patchMode,
        dirtyPages: previewScene?.effectsSince(drawn)?.dirtyPages };
    } finally {
      root.unmount();
      node.remove();
    }
  }, fixture);
  assert.deepEqual(preview, { initialBlock: "minecraft:oak_planks", retained: "minecraft:oak_planks",
    nextBlock: "minecraft:gold_block", previousBlock: "minecraft:oak_planks", patchMode: "patch", dirtyPages: ["0,0,0"] });
  console.log("An interrupted candidate preview preserved the drawn query and the next commit updated only the dirty page.");
}
if (!process.argv.includes("--dist")) {
  const server = await startTestVite({ root: studio, server: { watch: null, hmr: false } });
  try {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
    try { await checkSource(browser, server); }
    finally { await browser.close(); }
  } finally {
    await server.close();
  }
  await writeVerifyMarker(import.meta.url, { amberCells: "passed" }, "workflow-shell-conflict-source");
}

// Exercise the production file picker and scene query with an untouched WorldEdit file.
async function checkPackaged(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  const fixture = fileURLToPath(new URL("../../packages/schematic/test/fixtures/worldedit-v2.schem", import.meta.url));
  await page.locator('input[type=file][accept*=".schem"]').setInputFiles(fixture);
  await button(page, "作为新工程打开").click();
  await saved(page);
  await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
  const board = page.getByRole("complementary", { name: "工作流画板" });
  await expect(board.locator("[data-graph-node]")).toHaveCount(3);
  await expect(board.getByText(/室内改造需要已批准的外壳/u)).toHaveCount(0);
  const client = await connectWorkspace(page, base, "worldedit-v2");
  await openWorkflow(client, plannedImportedGraph(), { humanApproval: true });
  await expect(board.locator("[data-graph-node]")).toHaveCount(4);
  for (const [node, status] of [["base.shell", "succeeded"], ["plan.rooms", "awaiting_review"]]) {
    const stage = board.locator(`[data-workflow-node="${node}"]`);
    await button(board, "适应画布").click();
    await button(stage, node === "base.shell" ? "继续" : "使用示例").click();
    await expect(stage).toHaveAttribute("data-workflow-status", status);
  }
  const summary = await client.read("domain_call", { domain: "workflow", action: "get", args: {} });
  const denied = await client.read("domain_call", { domain: "workflow", action: "step", args: {
    guards: summary.guards, runId: summary.run.runId, expectedRunVersion: summary.run.runVersion,
    opId: "user-only-plan-approval", nodeId: "plan.rooms", action: "approve",
  } }, true);
  assert.equal(denied.stopReason.code, "human_gate");
  assert.equal(denied.error.recovery.retryable, false);
  assert.equal(denied.run.runVersion, summary.run.runVersion);
  assert.equal(denied.receipt, undefined);
  await expect(board.locator('[data-workflow-node="plan.rooms"]')).toHaveAttribute("data-workflow-status", "awaiting_review");
  console.log("Production Studio imported worldedit-v2.schem and reached plan.rooms review through the explicit planned fitout graph.");
  await context.close();
}
if (!process.argv.includes("--source")) {
  await withStudioBrowser(checkPackaged);
  await writeVerifyMarker(import.meta.url, { worldEditImport: "passed" }, "workflow-shell-conflict-dist");
}

async function connectWorkspace(page, base, title) {
  const agent = page.getByRole("complementary", { name: "建筑 Agent" });
  if (!await agent.isVisible()) await button(page, "Agent").click();
  if (!await agent.getByText("本机 MCP 已就绪", { exact: true }).isVisible()) await button(agent, "MCP").click();
  const client = await localWorkspace(page, base, title);
  await button(page, "Agent").click();
  return client;
}
