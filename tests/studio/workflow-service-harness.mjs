import assert from "node:assert/strict";
import { after, before } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const core = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));
const fixtures = viteFsUrl(new URL("./workflow-semantic-fixtures.mjs", import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
let server, browser, url;

before(async () => {
  server = await startTestVite({ root: studio, server: { watch: null, hmr: false } });
  url = "http://127.0.0.1:" + server.httpServer.address().port + "/__workflow-service-test__.html";
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
});

after(async () => {
  try { await browser?.close(); }
  finally { await server?.close(); }
});

export async function openPage(browserContext) {
  await browserContext.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Workflow service</title>" }));
  const page = await browserContext.newPage();
  await page.goto(url);
  await page.evaluate(async ({ coreUrl, fixtures }) => {
    const { SceneHistory, SceneOverlay } = await import(coreUrl);
    const { executeWorkflowTool } = await import("/src/workflowService.ts");
    const { createProject, saveProjectPatch, loadProject, readProjectHead } = await import("/src/storage.ts");
    const { workflowMacroDigest } = await import("/src/workflowRunState.ts");
    const { readWorkflowRun } = await import("/src/workflowStorage.ts");
    const { authoredShellGraph, createTemplateGraph, plannedWholeGraph, plannedShellGraph, plannedImportedGraph, strictPhotoGraph, preplannedShellGraph, replicaFitoutGraph } = await import(fixtures);
    const { starterMacro, starterInterior, starterMaterials, starterSemanticPlan } = await import("/src/workflowStarter.ts");
    const { starterJobs, starterJobSource } = await import("/src/workflowStarterProgram.ts");
    const size = { width: 32, height: 32, length: 32 };
    const scope = { contextRevision: 0, writeRange: null, live: false };
    let id = "test-project", project, history;
    const calls = { refreshes: 0, renders: [] };
    async function reload(projectId = id) {
      const previous = project;
      project = await loadProject(projectId);
      if (scope.live && id === projectId && previous && previous.generation !== project.generation) scope.contextRevision++;
      history = SceneHistory.fromSnapshot(project.snapshot);
      id = projectId;
    }
    async function seed(dimensions = size, expandable = false, parts, blocks = [], workflow, workflowMode) {
      const handmade = { id: "user-part", name: "Manual part",
        min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
      await createProject({ id, size: dimensions, title: "Workshop", updated: 1, expandable, workflowMode,
        snapshot: new SceneHistory(blocks, parts ?? [handmade], workflow).exportSnapshot() });
      await reload();
    }
    async function edit(blocks = []) {
      const head = await readProjectHead(id);
      const patch = new SceneOverlay(history).stageEdit({ blocks, meta: blocks.length ? { author: "user" } : { marker: "external-edit" } });
      await saveProjectPatch({ head, patch, opId: crypto.randomUUID() });
      await reload();
    }
    function read() {
      return { ...scope, projectId: id, title: project.title, revision: project.generation, size: project.size,
        workflowMode: project.workflowMode, expandable: project.expandable,
        projectBounds: { min: { x: 0, y: 0, z: 0 },
          max: { x: project.size.width - 1, y: project.size.height - 1, z: project.size.length - 1 } },
        timeline: { position: history.version, latestPosition: history.latestVersion }, blocks: history.blocks() };
    }
    const host = { read, verify: context => {
      if (context.contextRevision !== scope.contextRevision) throw new Error("scope changed");
    }, refresh: async () => { await reload(); calls.refreshes++; }, render: async (view, blocks) => {
      calls.renders.push({ id: view.viewId, blocks: blocks.length });
      return { mimeType: "image/png", data: "fake-renderer-used-only-to-probe-snapshot" };
    } };
    const invoke = (name, args = {}, caller = "mcp", signal, owner, mutation, windowId) =>
      executeWorkflowTool(host, name, args, caller, signal, owner, mutation, windowId);
    const versionGuards = () => ({ expectedProjectId: id, expectedRevision: project.generation, expectedContextRevision: scope.contextRevision });
    const readRun = () => invoke("workflow.get");
    async function readProtocolPages(cursor, get = args => invoke("workflow.get", args)) {
      const chunks = [];
      let offset = 0, maxPageBytes = 0;
      do {
        const page = await get({ protocolPage: { ...cursor, offset } });
        if (page.runId !== cursor.runId || page.runVersion !== cursor.runVersion || page.fingerprint !== cursor.fingerprint ||
            page.offset !== offset || page.nextOffset !== null && page.nextOffset !== offset + page.chunk.length) throw Error("Invalid workflow page.");
        chunks.push(page.chunk);
        maxPageBytes = Math.max(maxPageBytes, new TextEncoder().encode(JSON.stringify(page)).length);
        offset = page.nextOffset;
      } while (offset !== null);
      return { value: JSON.parse(chunks.join("")), pages: chunks.length, maxPageBytes };
    }
    const create = (graph, options) => invoke("workflow.create", { ...versionGuards(), ...(graph && { graph }), ...options });
    async function args(nodeId, action = "execute", input) {
      const { run } = await readRun();
      return { ...versionGuards(), runId: run.runId, expectedRunVersion: run.runVersion,
        opId: crypto.randomUUID(), nodeId, action, ...(input && { input }) };
    }
    const step = async (nodeId, action, input, caller, signal) =>
      invoke("workflow.step", await args(nodeId, action, input), caller, signal);
    const fullStep = async (nodeId, action, input, caller, signal) =>
      invoke("workflow.step", { ...await args(nodeId, action, input), compact: false }, caller, signal);
    async function driveWorkflow({ caller = "provider", resolveInput, afterStep } = {}) {
      const { advanceWorkflow, workflowAdvanceTransport } = await import("/src/workflowAdvance.ts");
      const transport = workflowAdvanceTransport(invoke, caller, read);
      const writes = [], requests = [], receipts = [];
      const result = await advanceWorkflow({ ...transport, signal: new AbortController().signal,
        resolveInput: request => {
          requests.push(request.nodeId);
          return resolveInput?.(request);
        },
        step: async (request, signal) => {
          writes.push(request);
          const receipt = await transport.step(request, signal);
          receipts.push(receipt);
          await afterStep?.(request, receipt);
          return receipt;
        },
      });
      return { result, writes, requests, receipts };
    }
    const approve = nodeId => step(nodeId, "approve", undefined, "user");
    const example = nodeId => step(nodeId, "execute", { useExample: true });
    async function createHouseWorkflow(options = { roles: true }, runOptions) {
      return create(authoredShellGraph(options), runOptions);
    }
    async function bindHousePalette(materials = starterMaterials) {
      const plan = starterSemanticPlan("standard");
      await step("plan.brief", "execute", { plan });
      return step("palette.roles", "execute", { bindings: Object.fromEntries(plan.roles.map(role => [role, materials[role]])) });
    }
    const plan = async runOptions => {
      await createHouseWorkflow(undefined, runOptions);
      await bindHousePalette();
      return step("plan.shell", "execute", { macro: starterMacro(project.size) });
    };
    async function houseJobs(nodeId) {
      const run = await readWorkflowRun(id), scene = history.workflowState();
      const palette = run.artifacts["palette.roles"].palette;
      const phase = nodeId === "build.interior" ? "interior" : "exterior";
      const selected = run.nodes[nodeId].stalePartIds;
      const jobs = starterJobs(phase, scene, palette, run.preset).filter(job => !selected || selected.includes(job.partId));
      return { jobs: jobs.map(job => ({ partId: job.partId, guideId: job.guideId, ...starterJobSource(job, scene),
        replacePart: scene.ownership.some(owner => owner.partId === job.partId) })) };
    }
    const buildHouse = async nodeId => step(nodeId, "execute", await houseJobs(nodeId));
    async function draftRooms({ preplan = false } = {}) {
      const scene = history.workflowState();
      const marker = preplan ? await workflowMacroDigest(scene.macro) : undefined;
      return step("plan.rooms", "execute", { interior: starterInterior(scene, "standard", marker) });
    }
    async function createImportedFitout(runOptions) {
      await create(plannedImportedGraph(), runOptions);
      return step("base.shell");
    }
    Object.assign(window, { seed, edit, scope, reload, read, readRun, readProtocolPages, create, args, step, fullStep, driveWorkflow, approve, example, plan,
      authoredShellGraph, createTemplateGraph, plannedWholeGraph, plannedShellGraph, plannedImportedGraph, strictPhotoGraph, preplannedShellGraph, replicaFitoutGraph, createHouseWorkflow, bindHousePalette, starterMacro, starterMaterials, houseJobs, buildHouse,
      draftRooms, createImportedFitout, invoke, host, calls, versionGuards,
      persisted: () => readWorkflowRun(id), scene: () => history.workflowState(), parts: () => history.parts(), SceneHistory, SceneOverlay });
  }, { coreUrl: core, fixtures });
  return page;
}

export async function sandbox(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  return { context, page: await openPage(context) };
}

export function assertAdvanceReason(driven, expected) {
  const trace = driven.writes.map(({ action, nodeId, expectedRunVersion }, index) => {
    const receipt = driven.receipts[index];
    return [action, nodeId, expectedRunVersion, receipt?.run?.runVersion, receipt?.run?.currentInstance, receipt?.status];
  });
  assert.equal(driven.result.reason, expected, `${driven.result.message ?? driven.result.reason} ${JSON.stringify(trace)}`);
}

export async function genericTools(page) {
  await page.evaluate(async () => {
    const { commitAgentBuild, loadProjectScene, saveProjectPatch, prepareProjectSave, commitPreparedProjectSave } = await import("/src/storage.ts");
    const { ProjectEditQueue } = await import("/src/projectEditQueue.ts");
    const { prepareAgentProgram } = await import("/src/agentPrograms.ts");
    const { commitEdit } = await import("/src/agentEditCandidates.ts");
    const { runProjectTool } = await import("/src/agentProjects.ts");
    async function context() {
      const c = read(), projectScene = await loadProjectScene(c.projectId);
      return { ...c, projectScene, scene: projectScene.history, generation: c.revision, windowSessionId: "generic-agent",
        selectionRevision: c.contextRevision, selection: c.projectBounds };
    }
    async function rawEdit(position, state) {
      const c = await context();
      const args = { projectId: c.projectId, windowSessionId: c.windowSessionId, generation: c.revision,
        selectionRevision: c.selectionRevision, operationId: crypto.randomUUID(), edits: [{ position, state }] };
      const result = await commitAgentBuild(c, args);
      await reload();
      return result.receipt;
    }
    async function preview(code) {
      const c = await context();
      const host = { owner: "generic-agent", windowId: "agent-window", projectId: c.projectId,
        verify: () => {}, read: () => ({ build: c }) };
      const draft = await prepareAgentProgram(host, { opId: crypto.randomUUID(),
        guards: { projectId: c.projectId, revision: c.revision, contextRevision: c.contextRevision },
        code, label: "generic preview" });
      if (draft.applied || (await loadProjectScene(c.projectId)).head.generation !== c.revision) throw new Error("Preview wrote history");
      const { program: result } = await commitEdit(host, { opId: crypto.randomUUID(), previewId: draft.previewId });
      await reload();
      return result;
    }
    async function checkout(position) {
      const c = await context();
      return runProjectTool("history.checkout", { ...versionGuards(), position }, { current: () => c, refresh: reload });
    }
    async function inferredSave(mode, position, state) {
      const c = await context(), { head, history } = c.projectScene;
      const queue = new ProjectEditQueue(head, history, { current: () => true, changed() {}, sending() {}, confirmed() {} });
      const patch = await queue.stage(overlay => overlay.stageEdit({ blocks: [{ ...position, state }], meta: { author: "agent" } }), c.title);
      if (mode === "queue") {
        await queue.drain();
        if (queue.state.problem) throw Error(queue.state.problem);
        return;
      }
      const save = { head, projectScene: c.projectScene, patch, opId: crypto.randomUUID() };
      return mode === "save" ? saveProjectPatch(save) : commitPreparedProjectSave(prepareProjectSave(save));
    }
    Object.assign(window, { rawEdit, preview, checkout, inferredSave });
  });
}
