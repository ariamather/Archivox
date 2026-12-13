import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
const server = process.env.STUDIO_URL ? undefined : await startTestVite({
  root: fileURLToPath(new URL("../../apps/studio/", import.meta.url)),
  server: { watch: null, hmr: false },
});
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
try {
  const studio = new URL("/__agent-programs-test__.html", process.env.STUDIO_URL ?? "http://127.0.0.1:" + server.config.server.port).href;
  const packages = viteFsUrl(new URL("../../packages/", import.meta.url));
  const page = await browser.newPage();
  await page.route(studio, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Construction programs</title>" }));
  await page.goto(studio);
  const routeRequests = [];
  page.on("request", request => routeRequests.push(request.url()));
  const results = await page.evaluate(async packages => {
    const { prepareAgentProgram, prepareAgentImport, putProgramChunk } = await import("/src/agentPrograms.ts");
    const { readAgentRecipe } = await import("/src/agentProgramsStorage.ts");
    const { commitEdit, discardEdit, inspectEditCandidate, prepareProgramEdit } = await import("/src/agentEditCandidates.ts");
    const store = await import("/src/storage.ts");
    const { encodeProjectFile, decodeProjectFile } = await import(packages + "project-file/src/index.ts");
    const { SceneHistory, SceneOverlay } = await import(packages + "core/src/index.ts");
    const { rows: createRegistry } = await import(packages + "mod-resources/src/create-registry-data.ts");
    const { executeWorkflowTool } = await import("/src/workflowService.ts");
    const point = (x, y, z) => ({ x, y, z });
    const size = { width: 14, height: 14, length: 14 };
    const reference = { ...point(1, 1, 1), state: "minecraft:glass" };
    const writeRange = { min: point(4, 1, 1), max: point(6, 2, 2) };
    const owner = "local-workbench-agent";
    let context, blockCatalog;
    async function read(id = "program-fixture", contextRevision = 4) {
      const current = await store.loadProject(id);
      const history = SceneHistory.fromSnapshot(current.snapshot);
      const { width, height, length } = current.size;
      const projectBounds = { min: point(0, 0, 0), max: point(width - 1, height - 1, length - 1) };
      context = { projectId: id, title: current.title, revision: current.generation, projectBounds, size: current.size,
        expandable: current.expandable, writeRange: current.expandable ? null : writeRange, contextRevision, blockCatalog,
        timeline: { position: history.version, latestPosition: history.latestVersion }, blocks: history.blocks(), parts: history.parts() };
      return current;
    }
    const stamp = () => ({ opId: crypto.randomUUID(), guards: { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision } });
    const host = () => ({ owner, windowId: "program-window", projectId: context.projectId, verify: () => {},
      read: () => ({ build: context }),
      async commit(request) {
        const result = await commitEdit(host(), request);
        await read(context.projectId, context.contextRevision);
        return result;
      },
    });
    const previewProgram = args => prepareAgentProgram(host(), args);
    const previewImport = args => prepareAgentImport(host(), args);
    const upload = args => putProgramChunk(host(), { ...args, opId: crypto.randomUUID() });
    const recipeAtHead = () => readAgentRecipe(context);
    const submit = async ({ opId, previewId }) => {
      const result = await host().commit({ opId, previewId });
      return { ...result.program, replayed: result.receipt.replayed };
    };
    const inspect = (previewId, authority = host()) => inspectEditCandidate(authority, previewId);
    async function checkout(position) {
      const scene = await store.loadProjectScene(context.projectId);
      const patch = new SceneOverlay(scene.history).stageMove(position);
      await store.saveProjectPatch({ head: scene.head, projectScene: scene, patch,
        moveTitle: scene.history.titleAtVersion(scene.head.summary.title, patch.to.cursor), opId: crypto.randomUUID() });
      await read(context.projectId, context.contextRevision);
    }
    const commit = preview => submit({ ...stamp(), previewId: preview.previewId });
    const rejecting = async action => { try { await action(); } catch (error) { return error.message; } return ""; };
    await store.createProject({ id: "program-fixture", title: "Construction", size,
      snapshot: new SceneHistory([reference]).exportSnapshot(), updated: Date.now() });
    await read();
    const code = `voxel.scope("plot", () => voxel.box(0,0,0,2,1,0,"minecraft:stone_bricks"));`;
    const args = { ...stamp(), code, seed: 13, label: "Construct the wall" };
    const invalid = await rejecting(() => previewProgram({ ...args, code: "void import('https://example.invalid/candidate')" }));
    const mixed = await rejecting(() => previewProgram({ ...args,
      code: "voxel.block(4,1,1,'minecraft:stone'); voxel.block(1,1,1,'minecraft:stone');" }));
    const retired = await rejecting(() => previewProgram({ ...args,
      code: "voxel.part('Retired', () => voxel.block(4,1,1,'minecraft:stone'))" }));
    const afterFailure = (await store.loadProject(context.projectId)).generation;
    const beforeRevision = context.revision;
    const preview = await previewProgram(args);
    const beforeApply = { timeline: context.timeline, blocks: context.blocks.length };
    const id = preview.previewId;
    const verified = (await inspect(id)).overlay.blocks().map(block => block.state);
    const denied = await rejecting(() => inspect(id, { ...host(), owner: "other-agent" }));
    const repeatedPreview = await previewProgram(args);
    const stale = await rejecting(() => inspect(id, { ...host(), read: () => ({ build: { ...context, contextRevision: 5 } }) }));
    const savedInput = { ...stamp(), previewId: id };
    const committed = await submit(savedInput);
    const repeatedCommit = await submit(savedInput);
    const afterApply = { blocks: context.blocks, parts: context.parts, timeline: context.timeline };
    const recipe = await recipeAtHead();
    const discarded = await previewProgram({ ...stamp(), code, label: "Discard separately" });
    const discard = await discardEdit(host(), { opId: "discard-program", previewId: discarded.previewId });
    const afterDiscard = { blocks: context.blocks, timeline: context.timeline, recipe: await recipeAtHead() };
    await checkout(0);
    const afterUndo = { blocks: context.blocks, timeline: context.timeline, recipe: await recipeAtHead() };
    await checkout(1);
    const afterRedo = await recipeAtHead();
    const expired = await rejecting(() => inspect(id));

    const payload = JSON.stringify({ format: "gmv1", palette: ["oak_planks"], parts: ["House/Sill"], runs: [[4,1,2,2,0,0]] });
    const chunks = [payload.slice(0, 31), payload.slice(31)];
    const send = index => upload({ uploadId: "upload-fixture", index, total: 2, data: chunks[index] });
    const pending = await send(1);
    const completed = await send(0);
    const uploadArgs = { ...stamp(), uploadId: "upload-fixture", label: "Import the sill" };
    const imported = await previewImport(uploadArgs);
    const repeatedImport = await previewImport(uploadArgs);
    await commit(imported);
    const afterUpload = await recipeAtHead();
    const portable = await store.loadProjectBundle(context.projectId);
    const archive = decodeProjectFile(encodeProjectFile(portable));
    const current = await store.loadProject(context.projectId);
    const copied = await store.copyProject(current);
    const recreated = await store.createProjectBundle(archive);
    const summaries = await store.listProjects();
    await read(copied.id);
    const copiedRecipe = await recipeAtHead();
    const copiedPreview = await rejecting(() => inspect(imported.previewId));
    await read(recreated.id);
    const recreatedRecipe = await recipeAtHead();

    await read();
    await checkout(1);
    const branched = await previewProgram({ ...stamp(), label: "Redesign sill",
      code: "voxel.block(4,1,2,'minecraft:gold_block');" });
    const committedBranch = await commit(branched);
    const branches = (await store.listProjects()).filter(row => row.title.includes("历史分支"));
    const branchRecipe = [];
    for (const branch of branches) {
      await read(branch.id);
      branchRecipe.push(await recipeAtHead());
    }

    await store.createProject({ id: "expandable", title: "Expandable", size: { width: 2, height: 2, length: 2 },
      expandable: true, snapshot: new SceneHistory().exportSnapshot(), updated: Date.now() });
    await read("expandable");
    await commit(await previewProgram({ ...stamp(), label: "Build outside starter plot",
      code: "voxel.block(26,8,49,'minecraft:andesite');" }));
    const grownProgram = context.size;
    await upload({ uploadId: "larger", index: 0, total: 1, data: JSON.stringify({
      format: "gmv1", palette: ["stone"], parts: ["East"], runs: [[55,4,2,3,0,0]],
    }) });
    await commit(await previewImport({ ...stamp(), uploadId: "larger", label: "Grow further east" }));
    const grownUpload = { size: context.size, blocks: context.blocks };

    async function empty(id, side = size, expandable = false, workflowMode) {
      await store.createProject({ id, title: id, size: side, expandable, workflowMode,
        snapshot: new SceneHistory().exportSnapshot(), updated: Date.now() });
      await read(id);
    }
    const program = (code, options = {}) => previewProgram({ ...stamp(), code, label: "Scoped fixture", ...options });
    await empty("mask-plot");
    const writeMask = new Set(["4,1,1", "6,1,1"]);
    context = { ...context, writeMask };
    const skipHole = `voxel.scope("plot", () => { voxel.block(0,0,0,"stone"); voxel.block(2,0,0,"stone"); });`;
    const rangedHole = await rejecting(() => program('voxel.block(5,1,1,"stone")'));
    const rangedMask = (await inspect((await program(skipHole)).previewId)).overlay.blocks();
    context = { ...context, writeRange: null };
    const maskOnly = (await inspect((await program(skipHole)).previewId)).overlay.blocks();
    const hole = await rejecting(() => program('voxel.block(5,1,1,"stone");'));
    const outside = await rejecting(() => program('voxel.block(14,1,1,"stone");'));
    const sparseUpload = async (id, x) => {
      await upload({ uploadId: id, index: 0, total: 1, data: JSON.stringify({ format: "gmv1",
        palette: ["stone"], parts: ["Probe"], runs: [[x,1,1,1,0,0]] }) });
      return { ...stamp(), uploadId: id, label: "Exact upload mask" };
    };
    const outOfMaskUpload = await sparseUpload("upload-in-hole", 5);
    const uploadHole = await rejecting(() => previewImport(outOfMaskUpload));
    const inMaskUpload = await sparseUpload("upload-in-mask", 4);
    const maskUpload = (await inspect((await previewImport(inMaskUpload)).previewId)).overlay.blocks();
    context = { ...context, writeMask: new Set() };
    const emptyMask = await rejecting(() => program(skipHole));
    context = { ...context, writeMask: undefined };
    const absentRole = await rejecting(() => program('voxel.block(1,1,1,"@wall");'));

    await empty("net-size", { width: 12, height: 12, length: 12 }, true);
    const beforeNoop = context.revision;
    const noop = await commit(await program('voxel.block(32,8,11,"stone"); voxel.clearOwn(32,8,11);'));
    const finitePlot = await rejecting(() => program('voxel.scope("plot",()=>voxel.block(12,0,0,"stone"));'));
    const finiteBox = await rejecting(() => program('voxel.scope({min:{x:12,y:0,z:0},max:{x:13,y:1,z:1}},()=>voxel.block(0,0,0,"stone"));'));
    const axisLimit = await rejecting(() => program('voxel.block(768,0,0,"stone");'));
    const jointExtent = await rejecting(() => program('voxel.block(767,767,0,"stone"); voxel.block(0,0,767,"stone");'));
    const macro = { front: "+z", storeys: [], guides: [
      { guideId: "pair", name: "Pair", kind: "mass", boxes: [
        { min: point(15, 1, 0), max: point(15, 1, 0) }, { min: point(17, 1, 0), max: point(17, 1, 0) },
      ] },
    ] };
    const badGuide = await rejecting(() => program(skipHole, { macro, guideId: "unknown" }));
    const guideGap = await rejecting(() => program('voxel.block(16,1,0,"stone");', { macro, guideId: "pair" }));
    const custom = await program('voxel.scope("pair",()=>voxel.block(0,0,0,"@wall"));',
      { macro, guideId: "pair", materials: { "@wall": "minecraft:stone_bricks" } });
    const noGuideExpansion = await rejecting(() => program('voxel.block(18,1,0,"stone");', { macro, guideId: "pair" }));
    await commit(custom);
    const customSize = context.size;
    const customRecipe = (await recipeAtHead()).recipe;
    const overwriteDenied = await rejecting(() => program('voxel.block(15,1,0,"stone");'));
    const overwrite = await commit(await program('voxel.block(15,1,0,"stone");', { allowOverwriteUnowned: true }));
    const unownedClear = await commit(await program('voxel.clearOwn(15,1,0);'));
    const shade = 'for(let x=0;x<8;x++) voxel.block(x,0,0,voxel.random()<0.5?"glass":"stone");';
    const sampled = async seed => (await inspect((await program(shade, { seed })).previewId)).overlay.blocks();
    const seeded = [await sampled(1), await sampled(1), await sampled(2)];
    context = { ...context, writeMask: new Set(["14,1,0"]) };
    const linked = await inspect((await program('voxel.block(14,1,0,"minecraft:oak_fence");', { autoConnect: true })).previewId);
    const neighbors = linked.overlay.blocks();

    blockCatalog = { "create:copycat_panel": createRegistry["create:copycat_panel"] };
    await empty("template-program");
    context = { ...context, templateDataVersion: 3465 };
    const templateSource = 'voxel.template(4,1,1,{state:"create:copycat_panel",cells:{material:{material:"minecraft:stone"}}});';
    await commit(await program(templateSource));
    const templateRows = (await store.loadProjectBundle(context.projectId));
    const templateBlock = SceneHistory.fromSnapshot(templateRows.snapshot).blocks()[0];
    const entityEdit = await rejecting(() => program('voxel.block(4,1,1,"stone");', { allowOverwriteUnowned: true }));
    await checkout(0);
    const templateUndone = context.blocks.length;
    await checkout(1);
    const templateRedo = [...context.blocks[0].entity];
    const templateArchive = decodeProjectFile(encodeProjectFile(templateRows));
    const templateReopened = [...SceneHistory.fromSnapshot(templateArchive.snapshot).blocks()[0].entity];

    blockCatalog = undefined;
    const invoke = (name, args, caller = "mcp") => executeWorkflowTool({ read: () => context, verify() {}, refresh() {} }, name, args, caller);
    const workflowGuards = () => ({ expectedProjectId: context.projectId, expectedRevision: context.revision,
      expectedContextRevision: context.contextRevision });
    const createRun = () => invoke("workflow.create", { ...workflowGuards(), graph: { template: "whole_build" } });
    await empty("run-appeared");
    context = { ...context, writeRange: null };
    const beforeRun = await program('voxel.block(4,1,1,"stone");');
    const beforeRunRevision = context.revision;
    const created = await createRun();
    const staleRead = await rejecting(() => inspect(beforeRun.previewId));
    const staleRun = await rejecting(() => commit(beforeRun));
    const duringRun = await program('voxel.block(4,1,1,"stone");');
    const previewReads = { runs: 0, keys: 0 };
    const get = IDBObjectStore.prototype.get, openKey = IDBIndex.prototype.openKeyCursor;
    IDBObjectStore.prototype.get = function(...args) {
      if (this.name === "workflowRuns") previewReads.runs++;
      return get.apply(this, args);
    };
    IDBIndex.prototype.openKeyCursor = function(...args) {
      if (this.objectStore.name === "workflowRuns") previewReads.keys++;
      return openKey.apply(this, args);
    };
    const pinnedPreview = await inspect(duringRun.previewId);
    try {
      pinnedPreview.verify();
      await pinnedPreview.durable();
    } finally {
      IDBObjectStore.prototype.get = get;
      IDBIndex.prototype.openKeyCursor = openKey;
    }
    const run = created.run;
    const advanced = await invoke("workflow.step", { ...workflowGuards(), runId: run.runId, expectedRunVersion: run.runVersion,
      nodeId: "build.whole", action: "execute", opId: "advance-the-run",
      input: { jobs: [{ partId: "floor", code: 'voxel.block(1,0,1,"stone")' }] } });
    if (advanced.error || advanced.inputError || !advanced.run?.candidateId || advanced.run.currentInstance !== "review.finish") {
      throw Error("Expected build.whole to produce a candidate for review: " + JSON.stringify(advanced));
    }
    if (advanced.run.runId !== run.runId || !(advanced.run.runVersion > run.runVersion)) {
      throw Error("Expected build.whole to advance the pinned run: " + JSON.stringify(advanced.run));
    }
    const changedRead = await rejecting(pinnedPreview.durable);
    const changedRun = await rejecting(() => commit(duringRun));
    const afterRun = await read("run-appeared");

    await empty("lock-race");
    const currentLock = await store.loadProjectScene(context.projectId);
    const beforeLock = context.revision;
    const lockPosition = point(4, 1, 1);
    const lockGuide = { guideId: "shell", name: "Shell", kind: "mass", boxes: [{ min: lockPosition, max: lockPosition }] };
    const shellLock = { baseMarker: "locked-while-compiling", partIds: ["shell-wall"] };
    const wall = { partId: "shell-wall", guideId: lockGuide.guideId, seed: 0, engineVersion: "scoped_v2", inputHash: "source", historyMarker: "base",
      spans: [{ start: lockPosition, length: 1, state: "minecraft:stone", priority: 0, under: [{ state: "minecraft:air" }] }] };
    const patch = new SceneOverlay(currentLock.history).stageEdit({ blocks: [{ ...lockPosition, state: "minecraft:stone" }],
      workflow: { guides: [lockGuide], ownership: [wall], shellLock }, meta: { marker: shellLock.baseMarker, author: "user" } });
    const BrowserWorker = globalThis.Worker;
    let lockedWhileCompiling;
    globalThis.Worker = class extends BrowserWorker {
      postMessage(request) {
        if (request.kind !== "compile") return super.postMessage(request);
        const complete = this.onmessage;
        const locking = store.saveProjectPatch({ head: currentLock.head, patch, opId: "lock-while-compiling", writeOrigin: "user" });
        this.onmessage = async event => { await locking; complete.call(this, event); };
        super.postMessage(request);
      }
    };
    try { lockedWhileCompiling = await rejecting(() => program('voxel.block(5,1,1,"stone");')); }
    finally { globalThis.Worker = BrowserWorker; }
    await read("lock-race");
    const afterLock = context.revision;
    await upload({ uploadId: "managed-import", index: 0, total: 1, data: JSON.stringify({ format: "gmv1",
      palette: ["stone"], parts: ["Probe"], runs: [[5,1,1,1,0,0]] }) });
    let starts = 0;
    globalThis.Worker = class extends BrowserWorker { constructor(...args) { super(...args); starts++; } };
    let managedPreview, managedImport;
    try {
      managedPreview = await rejecting(() => program('voxel.block(5,1,1,"stone");', { allowOverwriteUnowned: true }));
      managedImport = await rejecting(() => previewImport({ ...stamp(), uploadId: "managed-import", label: "Managed import" }));
    } finally { globalThis.Worker = BrowserWorker; }

    await empty("strict-overlay", size, false, "strict_replication");
    const strict = await program('voxel.block(4,1,1,"stone");');
    const strictOverlay = (await inspect(strict.previewId)).overlay.blocks();
    const strictCommit = await rejecting(() => commit(strict));
    await discardEdit(host(), { opId: "discard-strict", previewId: strict.previewId });
    const strictDiscarded = await rejecting(() => inspect(strict.previewId));

    const modId = "masonry:polished_slate";
    const modCatalog = { [modId]: { states: { finish: ["smooth", "rough"] }, defaults: { finish: "smooth" },
      nameEn: "Polished slate", tone: "#123456", tags: ["full"] } };
    await store.createProject({ id: "mod-program", title: "Mod program", size,
      snapshot: new SceneHistory().exportSnapshot(), updated: Date.now() });
    blockCatalog = modCatalog;
    await read("mod-program");
    const modCode = `voxel.set(4,1,1,'${modId}'); voxel.set(5,1,1,voxel.state('${modId}',{finish:'rough'}));`;
    const modPreview = await previewProgram({ ...stamp(), code: modCode, label: "Place mod blocks" });
    await submit({ ...stamp(), previewId: modPreview.previewId });
    const modStored = await store.loadProject(context.projectId);
    blockCatalog = undefined;
    await read("mod-program", 5);
    const expiredModPreview = await rejecting(() => submit({ ...stamp(), previewId: modPreview.previewId }));
    const unregisteredProgram = await rejecting(() => previewProgram({ ...stamp(), code: modCode, label: "Pack removed" }));
    const afterUnregistered = await store.loadProject(context.projectId);
    const modBundle = decodeProjectFile(encodeProjectFile(await store.loadProjectBundle(context.projectId)));
    const recreatedMod = await store.createProjectBundle(modBundle);
    await read(recreatedMod.id, 5);
    const reopenedMod = { blocks: context.blocks, recipe: (await recipeAtHead()).recipe };

    blockCatalog = modCatalog;
    await read("mod-program", 6);
    const modUploadId = "mod-gmv1";
    await upload({ uploadId: modUploadId, index: 0, total: 1,
      data: JSON.stringify({ format: "gmv1", palette: [`${modId}[finish=rough]`], parts: ["Slate sill"], runs: [[6,1,1,1,0,0]] }) });
    const modImport = await previewImport({ ...stamp(), uploadId: modUploadId, label: "Import mod sill" });
    await commit(modImport);
    const importedModStates = context.blocks.map(block => block.state);
    const modRevision = context.revision;
    const workerScopes = [];
    const WebWorker = globalThis.Worker;
    let advanceContext = true;
    globalThis.Worker = class extends WebWorker {
      postMessage(request) {
        super.postMessage(request);
        if (request.kind !== "compile" && request.kind !== "upload") return;
        const scope = request.kind === "compile" ? request.request.scope : request.scope;
        workerScopes.push({ kind: request.kind, blockCatalog: scope.blockCatalog });
        blockCatalog = undefined;
        context = { ...context, blockCatalog, contextRevision: context.contextRevision + Number(advanceContext) };
      }
    };
    let outdatedWorker, outdatedUploadWorker;
    try {
      outdatedWorker = await rejecting(() => previewProgram({ ...stamp(), code: modCode, label: "Change pack mid-program" }));
      blockCatalog = modCatalog;
      await read("mod-program", 8);
      advanceContext = false;
      await upload({ uploadId: "mod-race-upload", index: 0, total: 1,
        data: JSON.stringify({ format: "gmv1", palette: [modId], parts: ["Slate molding"], runs: [[6,1,2,1,0,0]] }) });
      outdatedUploadWorker = await rejecting(() => previewImport({ ...stamp(), uploadId: "mod-race-upload", label: "Change pack mid-import" }));
    } finally { globalThis.Worker = WebWorker; }
    const afterWorkerRaces = await store.loadProject(context.projectId);

    const legacyPoint = point(4, 1, 1);
    const legacyBlock = { ...legacyPoint, state: modId, entity: Uint8Array.of(7, 8) };
    const legacyPart = { id: "voxel-part:Legacy", name: "Legacy", min: legacyPoint, max: legacyPoint };
    await store.createProject({ id: "mod-legacy", title: "A legacy mod state", size,
      snapshot: new SceneHistory([legacyBlock], [legacyPart]).exportSnapshot(), updated: Date.now() });
    blockCatalog = modCatalog;
    await read("mod-legacy", 9);
    const noopCode = `voxel.set(4,1,1,'${modId}');`;
    const legacyPreview = await rejecting(() => previewProgram({ ...stamp(), code: noopCode,
      label: "Protect an existing mod block entity", allowOverwriteUnowned: true }));
    const legacy = await prepareProgramEdit(host(), { opId: "legacy-check", kind: "program",
      guards: { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision }, args: {},
    }, async () => ({ label: "Recheck before saving", code: noopCode, seed: 42,
      delta: { changes: [{ ...legacyPoint, state: `${modId}[finish=smooth]` }], writes: 1, parts: [] } }));
    const { program: revalidated } = await host().commit({ opId: "legacy-commit", previewId: legacy.previewId });
    const legacyStored = await store.loadProject(context.projectId);
    const legacyHistory = SceneHistory.fromSnapshot(legacyStored.snapshot);
    const unchangedLegacy = { state: legacyHistory.blocks()[0].state, entity: [...legacyHistory.blocks()[0].entity],
      cursor: legacyHistory.version };
    return { invalid, mixed, retired, afterFailure, beforeRevision, preview, beforeApply, committed, afterApply, recipe, verified, denied, repeatedPreview,
      repeatedCommit, stale, discard, afterDiscard, afterUndo, afterRedo, expired, pending, completed, imported, repeatedImport, afterUpload,
      archiveRecipes: archive.recipes, summaries, copiedRecipe, copiedPreview, recreatedRecipe, branchRecipe, branched, committedBranch,
      grownProgram, grownUpload, modPreview, modCode, modStored, expiredModPreview, unregisteredProgram, afterUnregistered,
      reopenedMod, modImport, importedModStates, outdatedWorker, outdatedUploadWorker, modRevision, afterWorkerRaces, workerScopes,
      legacyPreview, revalidated, unchangedLegacy, rangedMask, maskOnly, rangedHole, hole, outside, uploadHole, maskUpload,
      emptyMask, absentRole, beforeNoop, noop,
      finitePlot, finiteBox, axisLimit, jointExtent, badGuide, guideGap, customSize, customRecipe, noGuideExpansion,
      overwriteDenied, overwrite, unownedClear, seeded, neighbors, entityEdit, entity: [...templateBlock.entity], templateUndone,
      templateRedo, templateReopened, staleRead, changedRead, staleRun, changedRun, previewReads, beforeRunRevision, afterRunRevision: afterRun.generation,
      strictOverlay, strictCommit, strictDiscarded, lockedWhileCompiling, beforeLock, afterLock, managedPreview, managedImport, starts };
  }, packages);
  assert.match(results.invalid, /Imports are unavailable|asynchronous/);
  assert.match(results.mixed, /outside the active write selection/);
  assert.match(results.retired, /not a function/);
  assert.equal(results.afterFailure, results.beforeRevision);
  assert.equal(results.preview.applied, false);
  assert.equal(results.preview.revision, results.beforeRevision);
  assert.deepEqual(results.beforeApply, { timeline: { position: 0, latestPosition: 0 }, blocks: 1 });
  assert.equal(results.committed.revision, results.beforeRevision + 1);
  assert.deepEqual(results.preview.changes, { added: 6, removed: 0, replaced: 0 });
  assert.deepEqual(results.afterApply.timeline, { position: 1, latestPosition: 1 });
  assert.equal(results.afterApply.blocks[0].state, "minecraft:glass");
  assert.deepEqual(results.afterApply.parts.map(part => part.id), ["voxel-part:build"]);
  assert.equal(results.verified.length, 7);
  assert.match(results.denied, /Unknown previewId/);
  assert.deepEqual(results.repeatedPreview, results.preview);
  assert.deepEqual(results.repeatedCommit, { ...results.committed, replayed: true });
  assert.match(results.stale, /read the current/i);
  assert.equal(results.discard.status, "discarded");
  assert.deepEqual(results.afterDiscard.timeline, results.afterApply.timeline);
  assert.deepEqual(results.afterDiscard.blocks, results.afterApply.blocks);
  assert.deepEqual(results.afterUndo.timeline, { position: 0, latestPosition: 1 });
  assert.equal(results.afterUndo.blocks.length, 1);
  assert.equal(results.afterUndo.recipe.recipe, null);
  assert.deepEqual(results.afterRedo.recipe, results.recipe.recipe);
  assert.match(results.expired, /expired/);
  assert.deepEqual(results.pending.missing, [0]);
  assert.deepEqual(results.completed.missing, []);
  assert.equal(results.imported.imported, 2);
  assert.deepEqual(results.repeatedImport, results.imported);
  assert.deepEqual(results.afterUpload.recipe.parts.map(({ name, writes }) => [name, writes]),
    [["build", 6], ["House", 2], ["House/Sill", 2]]);
  assert.equal(results.afterUpload.recipe.source, "gmv1");
  assert.deepEqual(results.recipe.recipe.options, { autoConnect: false, allowOverwriteUnowned: false });
  assert.equal(results.recipe.recipe.engine, "scoped_v2");
  assert.match(results.recipe.recipe.catalogHash, /^[\da-f]{64}$/u);
  assert.equal(results.archiveRecipes.length, 2);
  assert.ok(results.archiveRecipes.every(recipe => !("owner" in recipe) && !("receipt" in recipe)));
  assert.ok(results.summaries.every(summary => !("programState" in summary)));
  assert.deepEqual(results.copiedRecipe.recipe, results.afterUpload.recipe);
  assert.deepEqual(results.recreatedRecipe.recipe, results.afterUpload.recipe);
  assert.match(results.copiedPreview, /Unknown previewId/);
  assert.equal(results.branched.history.cursor, 1);
  assert.equal(results.committedBranch.history.cursor, 2);
  assert.deepEqual(results.branchRecipe.map(({ recipe }) => recipe), [results.afterUpload.recipe]);
  assert.deepEqual(results.grownProgram, { width: 27, height: 9, length: 50 });
  assert.deepEqual(results.grownUpload.size, { width: 58, height: 9, length: 50 });
  assert.equal(results.grownUpload.blocks.length, 4);
  assert.deepEqual(results.modPreview.changes, { added: 2, removed: 0, replaced: 0 });
  assert.match(results.expiredModPreview, /expired/);
  assert.match(results.unregisteredProgram, /active catalog/);
  assert.equal(results.afterUnregistered.generation, results.modStored.generation);
  assert.deepEqual(results.afterUnregistered.snapshot, results.modStored.snapshot);
  assert.equal(results.reopenedMod.recipe.code, results.modCode);
  assert.deepEqual(results.reopenedMod.blocks.map(({ state }) => state), ["masonry:polished_slate[finish=smooth]", "masonry:polished_slate[finish=rough]"]);
  assert.deepEqual(results.modImport.changes, { added: 1, removed: 0, replaced: 0 });
  assert.deepEqual(results.importedModStates, ["masonry:polished_slate[finish=smooth]", "masonry:polished_slate[finish=rough]", "masonry:polished_slate[finish=rough]"]);
  assert.match(results.outdatedWorker, /read the current/i);
  assert.match(results.outdatedUploadWorker, /block catalog changed/i);
  assert.equal(results.afterWorkerRaces.generation, results.modRevision);
  assert.deepEqual(results.workerScopes.map(({ kind, blockCatalog }) => [kind, Object.keys(blockCatalog)]),
    [["compile", ["masonry:polished_slate"]], ["upload", ["masonry:polished_slate"]]]);
  assert.match(results.legacyPreview, /protected block entity/);
  assert.deepEqual(results.revalidated.changes, { added: 0, removed: 0, replaced: 0 });
  assert.deepEqual(results.unchangedLegacy, { state: "masonry:polished_slate", entity: [7, 8], cursor: 0 });
  assert.deepEqual(results.rangedMask, results.maskOnly);
  assert.deepEqual(results.maskOnly.map(({ x }) => x), [4, 6]);
  assert.match(results.rangedHole, /write selection/);
  assert.match(results.hole, /write selection/);
  assert.match(results.outside, /build bounds/);
  assert.match(results.uploadHole, /write selection/);
  assert.deepEqual(results.maskUpload.map(({ x }) => x), [4]);
  assert.match(results.emptyMask, /no writable cells/);
  assert.match(results.absentRole, /no writable binding/);
  assert.equal(results.noop.revision, results.beforeNoop);
  assert.equal(results.noop.writes, 2);
  assert.deepEqual(results.noop.size, { x: 12, y: 12, z: 12 });
  assert.deepEqual(results.noop.parts, []);
  for (const error of [results.finitePlot, results.finiteBox]) assert.match(error, /outside the active voxel scope/);
  assert.match(results.axisLimit, /build bounds/);
  assert.match(results.jointExtent, /build volume/);
  assert.match(results.badGuide, /Unknown target guide/);
  for (const error of [results.guideGap, results.noGuideExpansion]) assert.match(error, /falls outside target guide pair/);
  assert.deepEqual(results.customSize, { width: 16, height: 12, length: 12 });
  assert.equal(results.customRecipe.options.guideId, "pair");
  assert.deepEqual(results.customRecipe.options.materials, { "@wall": "minecraft:stone_bricks" });
  assert.match(results.overwriteDenied, /unowned block/);
  assert.equal(results.overwrite.changes.replaced, 1);
  assert.equal(results.unownedClear.changes.removed, 0);
  assert.deepEqual(results.seeded[0], results.seeded[1]);
  assert.notDeepEqual(results.seeded[0], results.seeded[2]);
  assert.ok(results.neighbors.some(block => block.x === 14 && block.state.includes("east=true")));
  assert.ok(results.neighbors.some(block => block.x === 15 && block.state === "minecraft:stone"));
  assert.match(results.entityEdit, /protected block entity/);
  assert.ok(results.entity.length > 0);
  assert.deepEqual(results.templateRedo, results.entity);
  assert.deepEqual(results.templateReopened, results.entity);
  assert.equal(results.templateUndone, 0);
  assert.deepEqual(results.previewReads, { runs: 0, keys: 2 });
  for (const error of [results.staleRead, results.changedRead]) assert.match(error, /workflow changed/i);
  for (const error of [results.staleRun, results.changedRun]) assert.match(error, /conflict|workflow changed|project changed|另一个窗口已更新/i);
  assert.equal(results.beforeRunRevision, results.afterRunRevision);
  assert.equal(results.strictOverlay.length, 1);
  assert.match(results.strictCommit, /strict replication mode/);
  assert.match(results.strictDiscarded, /expired/);
  assert.match(results.lockedWhileCompiling, /project.*changed/i);
  assert.equal(results.afterLock, results.beforeLock + 1);
  assert.equal(results.starts, 0);
  for (const error of [results.managedPreview, results.managedImport]) assert.match(error, /workflow-managed.*workflow\.get/);
  assert.ok(routeRequests.every(url => !url.includes("example.invalid")));
  console.log("Chrome isolated worker, all guards, retry, history/redo, GMV1 and portable recipe round trip passed.");
  await writeVerifyMarker(import.meta.url);
} finally {
  try { await browser.close(); }
  finally { await server?.close(); }
}
