import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sandbox } from "./workflow-service-harness.mjs";
import { houseSize, houseDelivery, houseMacro, houseJobs, stairBeam, repairedLintel } from "./workflow-walk-house.mjs";
import { buildSeed, inspectBuild, structureFingerprint } from "../../apps/cli/pipeline.mjs";
import { loadRecipe, plotBounds } from "../../apps/cli/recipe.mjs";
import { readWorkflowStage } from "../../apps/cli/workflow-stages.mjs";
import { openBuild } from "../../apps/cli/exports.mjs";
import { closeTestRelay, startTestWebRelay, viteFsUrl } from "../support/test-host.mjs";
import mcpBrowser from "../agent/mcp-browser.cjs";
import { toolLeaf, wireCall } from "../../apps/relay/catalog.mjs";
import { ellipse, faceLoftRecipe } from "./workflow-face-loft-fixtures.mjs";
import { starterMaterials } from "../../apps/studio/src/workflowStarter.ts";
import { rows as createRegistry } from "../../packages/mod-resources/src/create-registry-data.ts";
import { readProgramExample } from "../../packages/workflow-kernel/src/programExamples.ts";
import { compareBuildPositions } from "../../packages/workflow-kernel/src/buildInspection.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../apps/cli/voxel.mjs", import.meta.url));
const coreWorkflow = viteFsUrl(new URL("../../packages/core/src/workflow.ts", import.meta.url));
const workflowInspection = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowInspection.ts", import.meta.url));
async function runCli(args, expectedExit) {
  const { code = 0, stdout, stderr } = await exec(process.execPath, [cli, ...args]).catch(error => error);
  assert.equal(code, expectedExit, stderr || stdout);
  return JSON.parse(stdout);
}

async function standaloneRoutes(t, page, project) {
  const providerPath = "/parity-model/v1";
  const completionPath = providerPath + "/chat/completions";
  let modelReply;
  const relay = await startTestWebRelay({ hostedOAuth: true, serveUi(request, response, path) {
    const reply = modelReply;
    if (path !== completionPath || request.method !== "POST" || !reply) return false;
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      try {
        const body = reply(JSON.parse(Buffer.concat(chunks)));
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    });
    return true;
  } });
  t.after(() => closeTestRelay(relay));
  const base = new URL(page.url()).origin;
  // Proxy the harness's same-origin Studio connection to the isolated HTTP relay.
  await page.route(url => url.origin === base && (url.pathname.startsWith("/studio/") || url.pathname === "/health" || url.pathname === completionPath), async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const response = await route.fetch({ url: relay.base + path, headers: { ...request.headers(), host: new URL(relay.base).host, origin: relay.base } });
    await route.fulfill({ response });
  });
  const providerBase = base + providerPath;
  await page.evaluate(async ({ project, providerBase, fixtureUrl }) => {
    const { readFixture } = await import(fixtureUrl);
    document.head.insertAdjacentHTML("beforeend", '<meta name="voxel-relay" content="same-origin">');
    const { connectAgentRelay } = await import("/src/agentRelay.ts");
    const { requestProviderProposal } = await import("/src/agentProvider.ts");
    const { relayDispatch, dispatch } = await import("/src/agent/router/dispatch.ts");
    const { bindCall } = await import("/src/agent/router/scope.ts");
    const { resolveCall } = await import("/src/agent/router/resolve.ts");
    const { openProviderScope } = await import("/src/agent/router/provider.ts");
    const { commitEdit } = await import("/src/agentEditCandidates.ts");
    const { createProject, loadProjectScene } = await import("/src/storage.ts");
    let active;
    async function start(id, { writeRange = null, writeMask }, pair) {
      await createProject({ id, title: id, size: project.size, snapshot: new SceneHistory().exportSnapshot(), updated: 1 });
      await reload(id);
      Object.assign(scope, { writeRange, writeMask: writeMask && new Set(writeMask), blockCatalog: project.catalog,
        templateDataVersion: project.templateDataVersion });
      let projectScene = await loadProjectScene(id);
      const startRevision = projectScene.head.generation;
      const controller = new AbortController();
      const session = "window-" + id;
      const connection = { id: "external-" + id, controller, binding: { session, projectId: id } };
      const previews = { staged: { current: null }, show() {}, discard() { this.staged.current = null; },
        beginApply() {}, finishApply() {} };
      const router = { previews };
      const build = () => ({ ...read(), projectScene });
      let published = await readFixture(session, projectScene, build(), writeRange);
      const tools = {
        acquireConfirmedRead: () => published.acquireConfirmedRead(),
        read: () => ({ projectId: id, generation: read().revision, selectionRevision: 1, selection: writeRange,
          scene: projectScene.history, projectScene, windowSessionId: session }),
        decorateInboxResult: async (_session, _name, result) => result,
        commitCandidate: async (_session, authority, input) => {
          const result = await commitEdit({ ...authority, read: () => ({ build: build(), selection: tools.read() }) }, input);
          await reload(id);
          projectScene = await loadProjectScene(id);
          published = await readFixture(session, projectScene, build(), writeRange);
          return result;
        },
      };
      const relayHandoff = { current: null };
      const host = { mounted: () => true, readRelay: () => connection, providerOwner: "model-" + id,
        providerSignal: () => controller.signal, readLatest: () => ({ model: { buildContext: build(), selectionKey: "selection", scopeKey: "scope" },
          session, tools, relayHandoff }) };
      active = { id, host, router, controller, startRevision };
      if (!pair) return;
      return new Promise((resolve, reject) => {
        connectAgentRelay({ endpoint: { base: location.origin, surface: "web", expectedMode: "oauth" },
          sessionId: session, projectId: id, projectTitle: id, expectedMode: "oauth", signal: controller.signal,
          readBinding: () => ({ projectId: id, projectTitle: id }),
          dispatch: relayDispatch(host, router, connection), onStatus: status => {
            if (status.state === "waiting") resolve(status.code);
            if (status.state === "error") reject(new Error(status.error));
          } });
      });
    }

    async function propose() {
      const { controller, host, router } = active;
      const model = openProviderScope(host, router, controller, "general", {}, run => run());
      const answer = await requestProviderProposal({ kind: "byok", baseUrl: providerBase, model: "construction-parity" },
        "Stage the parity structure.", model.summary, controller.signal, { read: model.read });
      if (answer.kind !== "stage") throw new Error("The model returned no construction proposal.");
      return model.propose(answer);
    }

    window.parityRoutes = {
      start, propose,
      async apply({ name, arguments: args }) {
        const { host, router } = active;
        return dispatch(router, resolveCall(bindCall(host, host.providerOwner, { kind: "applyPreview" }), name, args));
      },
      async checkStaged() {
        if ((await loadProjectScene(active.id)).head.generation !== active.startRevision) throw new Error("Staging wrote history.");
      },
      async checkCommitted() {
        const saved = await loadProjectScene(active.id);
        if (saved.head.generation !== active.startRevision + 1 || saved.history.workflowState().ownership.length) {
          throw new Error("Standalone construction must commit one edit without workflow ownership.");
        }
        return saved.history.blocks();
      },
      stop() { active.controller.abort(); },
    };
  }, { project, providerBase, fixtureUrl: viteFsUrl(new URL("./workflow-read-fixture.mjs", import.meta.url)) });

  return async (id, provider, input, selection = {}) => {
    const pairing = await page.evaluate(({ id, provider, selection }) => window.parityRoutes.start(id, selection, !provider),
      { id, provider, selection });
    const wire = (leaf, args) => wireCall(toolLeaf(leaf), args);
    const stage = guards => wire("program.preview", { ...input, guards, opId: randomUUID() });
    const commit = previewId => wire("edit_commit", { previewId, opId: randomUUID() });
    let replies = 0;
    try {
      let committed;
      if (provider) {
        modelReply = ({ messages }) => {
          const read = messages.find(message => message.role === "tool");
          const tool = read ? stage(JSON.parse(read.content).guards) : wire("scene_state", {});
          return { choices: [{ message: { role: "assistant", tool_calls: [{
            id: "fixture-" + ++replies, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
          }] } }] };
        };
        const draft = await page.evaluate(() => window.parityRoutes.propose());
        assert.equal(replies, 2);
        await page.evaluate(() => window.parityRoutes.checkStaged());
        committed = await page.evaluate(request => window.parityRoutes.apply(request), commit(draft.previewId));
      } else {
        const token = await mcpBrowser.authorizeInBrowser(page.context(), pairing, id, relay.base);
        const headers = { Authorization: "Bearer " + token, "Mcp-Protocol-Version": "2025-11-25" };
        const rpc = async (method, params) => {
          const response = await mcpBrowser.jsonPost("/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params }, headers, relay.base);
          assert.equal(response.status, 200);
          const { result, error } = await response.json();
          assert.ok(result && !result.isError, JSON.stringify(error ?? result?.structuredContent));
          return result;
        };
        const call = async ({ name, arguments: args }) => (await rpc("tools/call", { name, arguments: args })).structuredContent;
        await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "construction-parity", version: "1" } });
        const { guards } = await call(wire("scene_state", {}));
        const { previewId } = await call(stage(guards));
        await page.evaluate(() => window.parityRoutes.checkStaged());
        committed = await call(commit(previewId));
      }
      assert.equal(committed.applied, true);
      return await page.evaluate(() => window.parityRoutes.checkCommitted());
    } finally {
      modelReply = undefined;
      await page.evaluate(() => window.parityRoutes.stop());
    }
  };
}

test("MCP, a BYOK proposal, workflow construction and CLI preserve the same authored structure and template bytes", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "voxel-four-entry-parity-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const size = { width: 48, height: 18, length: 48 };
  const full = { guideId: "parity", name: "Parity plot", kind: "mass", boxes: [plotBounds(size)] };
  const tower = { guideId: "tower", parentId: "parity", name: "Small tower", kind: "mass",
    boxes: [{ min: { x: 2, y: 1, z: 2 }, max: { x: 18, y: 8, z: 18 } }],
    loftProfile: { kind: "ellipse", center: { x: 10, z: 10 }, slices: [{ y: 1, rx: 5, rz: 5 }, { y: 9, rx: 4, rz: 4 }] } };
  const macro = { front: "+z", storeys: [], guides: [full, tower] };
  const roof = readProgramExample("hip_roof_skylight");
  const materials = { ...roof.fixture.materials, "@wall": "minecraft:stone_bricks", "@accent": "minecraft:lime_concrete" };
  const code = `
    voxel.loft({guideId:voxel.guide("tower").id},"@wall",{hollow:true,wallThickness:1.5});
    voxel.transformed({x:20,y:0,z:18},{},()=>{ ${roof.code} });
    voxel.stairRun({from:[3,1,38],to:[16,5,38]}, {width:3,tread:"@wall",headroom:3});
    for(let x=0;x<5;x++) voxel.block(x,0,46,voxel.random()<0.5?"@accent":"@wall");
    voxel.template(46,0,46,{state:"create:copycat_panel",cells:{material:{material:"minecraft:stone"}}});
  `;
  const catalog = { "create:copycat_panel": createRegistry["create:copycat_panel"] };
  const seed = 82931;
  const path = join(tmp, "fixture.json");
  await writeFile(path, JSON.stringify({ size, macro, materials, autoConnect: true,
    stages: [{ jobs: [{ partId: "build", guideId: "parity", code }] }] }));
  const cliBuild = await buildSeed(await loadRecipe([path], {}, catalog), seed, { blockCatalog: catalog });
  const { page } = await sandbox(t);
  const preview = await standaloneRoutes(t, page, { size, catalog, templateDataVersion: 3465 });
  const input = { label: "Four entry points", code, seed, macro, guideId: "parity", materials, autoConnect: true };
  const mcp = await preview("mcp-parity", false, input);
  const byok = await preview("byok-parity", true, input);
  const mask = { writeMask: ["4,1,1", "6,1,1"] };
  const small = { label: "Mask", code: 'voxel.scope("plot",()=>{voxel.block(0,0,0,"stone");voxel.block(2,0,0,"glass")});' };
  const maskedMcp = await preview("mcp-mask", false, small, mask);
  const maskedByok = await preview("byok-mask", true, small, mask);
  const workflow = await page.evaluate(async ({ size, macro, code, materials, seed: rngSeed, catalog }) => {
    scope.blockCatalog = catalog;
    scope.templateDataVersion = 3465;
    scope.writeMask = undefined;
    const { createProject } = await import("/src/storage.ts");
    await createProject({ id: "workflow-parity", title: "Workflow parity", size, snapshot: new SceneHistory().exportSnapshot(), updated: 1 });
    await reload("workflow-parity");
    await create(authoredShellGraph({ roles: true, interior: false }), { humanApproval: true });
    await step("plan.brief", "execute", { plan: { brief: "Build a tower, staircase, and canopy", style: "Masonry",
      components: ["Tower", "Stair", "Canopy"], roles: Object.keys(materials) } });
    await step("palette.roles", "execute", { bindings: materials });
    await step("plan.shell", "execute", { macro });
    await approve("plan.shell");
    const built = await step("build.shell", "execute", { code, seed: rngSeed, partId: "build", guideId: "parity", autoConnect: true });
    const candidate = (await persisted()).artifacts["build.shell"]?.candidate;
    if (!candidate) throw new Error(built.run.nodes["build.shell"].error ?? "No workflow candidate");
    return candidate.changes;
  }, { size, macro, code, materials, seed, catalog });
  const normalize = blocks => [...blocks].sort(compareBuildPositions).map(({ x, y, z, state, entity }) =>
    [x, y, z, state, entity === undefined ? null : Array.from(entity)]);
  for (const blocks of [mcp, byok, workflow]) {
    assert.deepEqual(normalize(blocks), normalize(cliBuild.blocks));
    assert.equal(structureFingerprint(blocks), cliBuild.report.structureHash);
  }
  assert.deepEqual(normalize(maskedMcp), normalize(maskedByok));
  assert.deepEqual(normalize(maskedMcp).map(([x, y, z]) => [x, y, z]), [[4, 1, 1], [6, 1, 1]]);
  const entities = cliBuild.blocks.filter(block => block.entity?.length);
  assert.equal(entities.length, 1);
  t.diagnostic(JSON.stringify({ blocks: cliBuild.blocks.length, structureHash: cliBuild.report.structureHash, entityBytes: entities[0].entity.length }));
});

test("same recipe and seed yield identical blocks, ownership and candidate hashes in Node and the Studio Web Worker", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "voxel-parity-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, "recipe.json");
  await writeFile(file, JSON.stringify({ size: [8, 5, 8], stages: [
    { jobs: [{ code: 'voxel.box(1,0,1,6,0,6,"stone");' }] },
    { jobs: [{ code: 'voxel.block(1,1,1,voxel.random()<0.5?"bricks":"glass");' }] },
  ] }));
  const recipe = await loadRecipe([file], {});
  const seed = 17;
  const node = await buildSeed(recipe, seed);
  const { page } = await sandbox(t);
  const studio = await page.evaluate(async ({ recipe, bounds, seed }) => {
    const { compileWorkflowBatch, materializeWorkflowBlocks } = await import("/src/workflowCandidateBatch.ts");
    let blocks = [], scene = { macro: recipe.macro, guides: recipe.macro.guides, ownership: [] };
    let marker = "base", generation = 0;
    for (const stage of recipe.stages) {
      const candidate = await compileWorkflowBatch({ ...stage, engine: "scoped_v2", projectId: recipe.projectId,
        baseMarker: marker, baseGeneration: generation++, scene, seed,
        scope: { blocks, projectBounds: bounds, size: recipe.size, writeRange: null } });
      blocks = materializeWorkflowBlocks(blocks, candidate.changes);
      scene = { ...scene, ownership: candidate.ownership };
      marker = candidate.candidateId;
    }
    return { blocks, ownership: scene.ownership, candidateId: marker };
  }, { recipe, bounds: plotBounds(recipe.size), seed });
  assert.equal(node.report.structureHash, structureFingerprint(studio.blocks));
  assert.equal(node.report.candidateId, studio.candidateId);
  const { SceneHistory } = await import("../../packages/core/src/index.ts");
  assert.deepEqual(SceneHistory.fromSnapshot(node.project.snapshot).workflowState().ownership, studio.ownership);
});

test("scoped construction produces identical geometry through MCP, the model proposal handler, workflow build and CLI", async t => {
  const size = { width: 28, height: 16, length: 28 };
  const bounds = plotBounds(size);
  const guideId = "site", partId = "build", randomSeed = 42;
  const macro = { front: "+z", storeys: [], guides: [
    { guideId, kind: "mass", name: "Site", boxes: [bounds] },
    { guideId: "tower", parentId: guideId, kind: "mass", name: "Tower",
      boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 10, y: 6, z: 10 } }],
      loftProfile: ellipse([[1, 3], [3, 3], [5, 2]], { x: 6, z: 6 }) },
  ] };
  const code = [
    faceLoftRecipe({ guideId: "tower" }, {}, 1, "@wall"),
    'voxel.stairRun({from:[1,1,18],to:[8,3,18]},{width:1,tread:"minecraft:stone_stairs",exit:{depth:2}});',
    'voxel.fieldShell({footprint:[[14,4],[24,4],[24,14],[14,14]],surface:{kind:"hip",ridgeAxis:"x",eaveY:7,rise:3}},' +
      '{faces:{outer:"minecraft:stone_bricks"},finish:{mode:"forms"}});',
    'for (let x=0;x<8;x++) voxel.block(x,0,26,voxel.noise(x/2)<0.5?"minecraft:glass":"@wall");',
  ].join("\n");
  const { "@shaft": _workshopShaft, ...materials } = starterMaterials;
  const input = { label: "Construction parity", code, seed: randomSeed, macro, guideId, materials };
  const tmp = await mkdtemp(join(tmpdir(), "voxel-construction-parity-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, "recipe.json");
  await writeFile(file, JSON.stringify({ size, macro, materials: input.materials,
    stages: [{ jobs: [{ code, partId, guideId }] }] }));
  const cli = await buildSeed(await loadRecipe([file], {}), randomSeed);
  const { SceneHistory } = await import("../../packages/core/src/index.ts");
  const cliBlocks = SceneHistory.fromSnapshot(cli.project.snapshot).blocks();
  const workflow = await sandbox(t);
  const workflowBlocks = await workflow.page.evaluate(async ({ size, input, partId }) => {
    await seed(size, false, []);
    await create(authoredShellGraph({ roles: true, interior: false }), { humanApproval: true });
    await bindHousePalette(input.materials);
    await step("plan.shell", "execute", { macro: input.macro });
    await approve("plan.shell");
    const { run } = await step("build.shell", "execute", { code: input.code, partId, guideId: input.guideId, seed: input.seed });
    const candidate = (await persisted()).artifacts["build.shell"]?.candidate;
    if (!candidate) throw new Error(JSON.stringify(run?.nodes["build.shell"]));
    return candidate.changes;
  }, { size, input, partId });
  assert.deepEqual(rows(workflowBlocks), rows(cliBlocks));
  assert.equal(structureFingerprint(workflowBlocks), cli.report.structureHash);

  const { page } = await sandbox(t);
  const preview = await standaloneRoutes(t, page, { size });
  const writeMask = [];
  for (let x = 0; x < size.width; x++) for (let y = 0; y < size.height; y++) for (let z = 0; z < size.length; z++) {
    writeMask.push(`${x},${y},${z}`);
  }
  for (const provider of [false, true]) {
    const route = provider ? "BYOK" : "MCP";
    const committed = await preview("geometry-" + route, provider, input, { writeRange: bounds, writeMask });
    assert.deepEqual(rows(committed), rows(cliBlocks), route);
    assert.equal(structureFingerprint(committed), cli.report.structureHash, route);
  }
  t.diagnostic(JSON.stringify({ blocks: cliBlocks.length, structureHash: cli.report.structureHash }));
  function rows(blocks) {
    return blocks.map(({ x, y, z, state, entity }) => [x, y, z, state, entity && Array.from(entity)])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  }
});

test("a facade without occupied mirror pairs gates real Studio approval exactly like CLI inspection", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    const macro = (await persisted()).artifacts["plan.shell"].macro;
    delete macro.bays;
    macro.guides.find(guide => guide.guideId === "house").symmetryIntent = true;
    await step("plan.shell", "approve", { macro }, "user");
    await step("review.shell", "configure", { inspection: { rules: { floating_clusters: "warning", facade_symmetry: "error" } } }, "user");
    const built = await fullStep("build.shell", "execute", { guideId: "house", partId: "stone", code: 'voxel.scope("house", {}, () => voxel.block(2,0,2,"@wall"));' });
    if (!built.run.artifacts["build.shell"]) throw new Error(built.run.nodes["build.shell"].error);
    const outputs = [];
    for (const level of ["error", "warning"]) {
      if (level === "warning") await step("review.shell", "configure", { inspection: { rules: { facade_symmetry: level } } }, "user");
      const checked = await fullStep("review.shell");
      const report = checked.run.artifacts["review.shell"].report;
      const run = await persisted();
      const candidate = run.artifacts["build.shell"].candidate;
      const { size } = read();
      const rejection = await approve("review.shell").then(() => null, error => error.message);
      outputs.push({ candidate, size, macro, inspection: run.nodes["review.shell"].inspection, report, rejection });
      if (level === "error" && !rejection) break;
    }
    return outputs;
  });
  for (const [index, { candidate, size, macro, inspection, report, rejection }] of result.entries()) {
    const cli = inspectBuild({ size }, candidate.changes, { macro }, candidate, { inspection, stage: readWorkflowStage("build.shell", "shell_then_interior") });
    assert.deepEqual(report.verdict, cli.verdict);
    assert.equal(report.coverage.complete, true);
    assert.ok(report.issues.some(issue => issue.rule === "facade_symmetry" && issue.severity === "unknown"));
    assert.deepEqual(report.verdict.reasons, index ? [] : ["required_unknown"]);
    if (index) assert.equal(rejection, null);
    else assert.match(rejection, /required_unknown/);
  }
  assert.equal(result.length, 2);
});

test("CLI, Studio sync and a real inspection Worker agree per rule and named target before blockage, after blockage and after repair", async t => {
  const { page } = await sandbox(t);
  const tmp = await mkdtemp(join(tmpdir(), "voxel-walk-parity-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const file = join(tmp, "walk.json");
  const delivery = houseDelivery;
  const stages = [];
  for (const [index, jobs] of [houseJobs, [stairBeam], [repairedLintel]].entries()) {
    const blocked = index === 1;
    const expectedExit = Number(blocked);
    stages.push({ jobs });
    await writeFile(file, JSON.stringify({ size: houseSize, macro: houseMacro, delivery, stages }));
    const out = join(tmp, String(index)), seed = join(out, "seed-0");
    const [row] = await runCli(["build", file, "--out", out], expectedExit);
    const cliReport = await runCli(["inspect", seed], expectedExit);
    const { project, candidateId, scene, blocks, previous } = await openBuild(seed);
    assert.deepEqual(row.assessment, previous.assessment);
    assert.deepEqual(previous.assessment, { ...cliReport.assessment, source: "candidate" });
    assert.deepEqual(cliReport.assessment.targets.map(target => [target.id, target.status]),
      [["study", "reached"], ["attic", blocked ? "blocked" : "reached"]]);
    assert.equal(cliReport.assessment.source, "scene");
    assert.deepEqual(cliReport.assessment.entry, delivery.entry);
    assert.equal(cliReport.assessment.reached, blocked ? 1 : 2);
    assert.equal(cliReport.assessment.total, 2);
    const input = { source: "scene", nodeId: "review.finish", phase: "whole", repair: { build: "build.whole" }, candidate: { candidateId, nodeId: "build.whole", projectId: project.sourceProjectId,
      ownership: scene.ownership }, size: project.size, blocks, macro: scene.macro, delivery,
      resourceFingerprint: cliReport.resourceFingerprint };
    const [sync, worker] = await page.evaluate(async ({ input, coreWorkflow, workflowInspection }) => {
      const { evaluateInspection } = await import(coreWorkflow);
      const { inspectWorkflowCandidate } = await import(workflowInspection);
      const { inspectWorkflowCandidateInWorker } = await import("/src/workflowInspectionWorker.ts");
      const reports = [inspectWorkflowCandidate(input), await inspectWorkflowCandidateInWorker(input)];
      return reports.map(report => ({ ...report,
        verdict: evaluateInspection({ ...report, delivery: input.delivery }, input.inspection, input.source) }));
    }, { input, coreWorkflow, workflowInspection });
    assert.deepEqual(worker, sync);
    // Compare every kernel field on the JSON boundary. The CLI also returns file and resource identity.
    for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(sync)))) {
      assert.deepEqual(cliReport[key], value, key);
    }
  }
});

for (const [name, explicit] of [["explicit whole_build graph", true], ["whole_build", false]]) test(
  name + " review and CLI agree on the blocked and repaired full-plot build", async t => {
  const { page } = await sandbox(t);
  const tmp = await mkdtemp(join(tmpdir(), "voxel-free-plot-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const jobs = [...houseJobs.filter(job => job.partId !== "lintel"), stairBeam];
  const stages = [jobs, [repairedLintel]].map(batch => ({ jobs: batch.map(({ guideId, ...job }) => job) }));
  const [template, layout, build, review] = ["whole_build", "plan.plot", "build.whole", "review.finish"];
  const snapshots = await page.evaluate(async ({ size, delivery, stages, template, explicit, layout, build, review }) => {
    await seed(size, false, []);
    const graph = structuredClone(explicit ? plannedWholeGraph() : createTemplateGraph(template));
    if (!explicit) graph.instances.find(node => node.id === review).config.delivery = delivery;
    const opening = await create(graph);
    if (opening.run.currentInstance !== (explicit ? layout : build)) throw new Error("Unexpected first instance.");
    if (explicit) {
      await step(layout, "execute", { delivery });
      await approve(layout);
    }
    const snapshots = [];
    for (const [index, stage] of stages.entries()) {
      if (index) await step(build, "rerun", { partIds: ["lintel"] });
      const built = await fullStep(build, "execute", stage);
      if (built.run.nodes[build].error) throw new Error(built.run.nodes[build].error);
      const checked = await fullStep(review);
      const run = await persisted();
      const { candidate } = run.artifacts[build];
      const { report } = checked.run.artifacts[review];
      snapshots.push({ blocks: candidate.changes, inspection: run.nodes[review].inspection, report });
    }
    const accepted = await fullStep(review, "approve", { candidateId: snapshots.at(-1).report.candidateId });
    if (accepted.status !== "succeeded") throw new Error(JSON.stringify(accepted.error ?? accepted.stopReason));
    return snapshots.map(snapshot => ({ ...snapshot, macro: scene().macro }));
  }, { size: houseSize, delivery: houseDelivery, stages, template, explicit, layout, build, review });
  for (const [index, { blocks, inspection, report, macro }] of snapshots.entries()) {
    const path = join(tmp, "recipe.json"), out = join(tmp, String(index));
    await writeFile(path, JSON.stringify({ size: houseSize, delivery: houseDelivery, inspection, stages: stages.slice(0, index + 1), template }));
    const [result] = await runCli(["build", path, "--out", out], index ? 0 : 1);
    const { scene, previous } = await openBuild(join(out, "seed-0"));
    assert.deepEqual(scene.macro, macro);
    assert.equal(result.structureHash, structureFingerprint(blocks));
    assert.deepEqual(result.verdict, report.verdict);
    assert.equal(previous.nodeId, report.nodeId);
    assert.deepEqual(previous.assessment.rules, report.assessment.rules);
    assert.deepEqual(previous.assessment.targets, report.assessment.targets);
    assert.equal(report.assessment.reached, index ? 2 : 1);
    assert.equal(report.assessment.total, 2);
  }
});
