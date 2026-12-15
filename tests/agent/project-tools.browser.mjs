import { plannedWholeGraph, plannedShellGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile } from "../../packages/project-file/src/index.ts";
import { decodeSchematic } from "../../packages/schematic/src/index.ts";
import { readFile } from "node:fs/promises";
import { startTestVite } from "../support/test-host.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";
import { localWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { jsonPost } from "./mcp-browser.cjs";

const defaultSize = { width: 19, height: 12, length: 17 };
const plotSize = { width: 44, height: 24, length: 36 };
const excessiveSize = { width: 512, height: 512, length: 257 };
const invalidShapes = [null, [1, 1, 1], { width: 1, height: 1 }, { ...plotSize, x: 1 },
  ...[0, 769, 1.5, "1"].map(width => ({ width, height: 1, length: 1 }))];
const creation = args => ({ domain: "project", action: "create", args });
const resizing = args => ({ domain: "project", action: "resize", args });
const projectList = api => api.read("domain_call", { domain: "project", action: "list", args: {} });

async function sceneSize(api, size) {
  const scene = await api.read("scene_state");
  assert.deepEqual(scene.size, { x: size.width, y: size.height, z: size.length });
  assert.equal(scene.blockCount, 0);
  return scene;
}

async function directCreation(browser) {
  const server = await startTestVite({ configFile: false, logLevel: "error" });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const url = `http://127.0.0.1:${server.httpServer.address().port}/project-creation-test`;
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto(url);
    const result = await page.evaluate(async ({ defaultSize, plotSize, excessiveSize, invalidShapes }) => {
      const { runProjectTool } = await import("/src/agentProjects.ts");
      const { runKeyedProjectTool } = await import("/src/agentProjectOperations.ts");
      const { createAgentProject, loadProjectScene, listProjects } = await import("/src/storage.ts");
      const { projectCommitDigest } = await import("/src/projectPersistenceProtocol.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage();
      const sourceId = await createAgentProject("Original", defaultSize);
      const source = await loadProjectScene(sourceId);
      const guards = { projectId: sourceId, revision: source.head.generation, contextRevision: 0 };
      const directGuards = { expectedProjectId: guards.projectId, expectedRevision: guards.revision,
        expectedContextRevision: guards.contextRevision };
      function host(contextRevision = 0, activationFailure = false) {
        let scene = source;
        return {
          current: () => ({ projectId: scene.head.id, revision: scene.head.generation, contextRevision, projectScene: scene }),
          activeProject: () => scene,
          async activate(id, verify) {
            if (activationFailure) throw new Error("injected activation failure");
            const next = await loadProjectScene(id);
            verify();
            scene = next;
            return scene;
          },
        };
      }
      const create = (args, current = host()) => runProjectTool("project.create", { ...directGuards, ...args }, current);
      const rejection = promise => promise.then(() => undefined, ({ name, code, message }) => ({ name, code, message }));
      const invalid = await Promise.all([...invalidShapes, undefined, excessiveSize].map((size, i) =>
        rejection(create({ name: "Invalid", opId: "invalid-" + i, size }))));
      const countAfterInvalid = (await listProjects()).length;

      const legacy = { name: "Legacy workshop", opId: "before-size-support" };
      const requestDigest = await projectCommitDigest(JSON.stringify([legacy.name, sourceId, guards.revision, guards.contextRevision]));
      const legacyId = await createAgentProject(legacy.name, defaultSize, undefined, { opId: legacy.opId, requestDigest });
      const legacyReplay = await create(legacy);
      const legacyConflict = await rejection(create({ ...legacy, size: defaultSize }));

      const request = { name: "Saved before activation", opId: "sized-creation", size: plotSize };
      const commit = storage.commitProject;
      let lostResponse = false;
      storage.commitProject = async (encoded, key) => {
        const result = await commit(encoded, key);
        if (key?.opId === request.opId) {
          lostResponse = true;
          throw new Error("injected lost commit response");
        }
        return result;
      };
      let failed;
      try { failed = await create(request, host(0, true)); }
      finally { storage.commitProject = commit; }
      const detached = await create(request, host(1));
      const resumed = await create({ ...request, size: { length: plotSize.length, height: plotSize.height, width: plotSize.width } });
      const { head, history } = await loadProjectScene(resumed.targetId);
      const resized = await rejection(create({ ...request, size: { ...plotSize, width: 45 } }));
      const omitted = await rejection(create({ name: request.name, opId: request.opId }));

      const concurrent = { name: "Concurrent sized creation", size: plotSize, opId: "owner-concurrency", guards };
      const keyed = windowId => runKeyedProjectTool("project.create", concurrent, host(), {
        projectId: sourceId, owner: "shared-owner", windowId, verify: () => {},
      });
      const [first, second] = await Promise.all([keyed("one"), keyed("two")]);
      return { invalid, countAfterInvalid, legacyId, legacyReplay, legacyConflict, lostResponse, failed, detached, resumed,
        size: head.summary.size, blockCount: history.blockCount, resized, omitted, first, second,
        projects: (await listProjects()).map(project => ({ id: project.id, title: project.title })) };
    }, { defaultSize, plotSize, excessiveSize, invalidShapes });
    assert.equal(result.countAfterInvalid, 1);
    assert(result.invalid.slice(0, -1).every(error => error?.name === "TypeError"));
    assert.equal(result.invalid.at(-1)?.code, "invalid_project_size");
    assert.equal(result.legacyReplay.targetId, result.legacyId);
    assert.equal(result.legacyReplay.status, "active");
    for (const conflict of [result.legacyConflict, result.resized, result.omitted]) assert.match(conflict?.message ?? "", /操作 ID/);
    assert.equal(result.lostResponse, true);
    assert.deepEqual(result.failed, { targetId: result.resumed.targetId, status: "committed", switched: false,
      activation: "failed", activationError: "injected activation failure" });
    assert.deepEqual(result.detached, { targetId: result.resumed.targetId, status: "committed", switched: false, activation: "context_changed" });
    assert.equal(result.resumed.status, "active");
    assert.equal(result.resumed.switched, true);
    assert.deepEqual(result.size, plotSize);
    assert.equal(result.blockCount, 0);
    assert.equal(result.first.targetId, result.second.targetId);
    assert.deepEqual(result.projects.filter(project => project.title === "Concurrent sized creation"),
      [{ id: result.first.targetId, title: "Concurrent sized creation" }]);
    assert.equal(result.projects.length, 4);
  } finally {
    try { await context.close(); }
    finally { await server.close(); }
  }
}

async function sizedCreation(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(base);
    await saved(page);
    let api = await localWorkspace(page, base, await page.locator("h1").innerText());
    const before = await api.read("scene_state");
    const originalProjects = await projectList(api);
    const request = { name: "Sized dock", opId: "sized-dock", guards: before.guards };
    for (const size of invalidShapes) {
      const response = await jsonPost("/mcp", { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call",
        params: { name: "domain_call", arguments: creation({ ...request, size }) } },
      { "MCP-Protocol-Version": "2025-11-25" }, base);
      assert.equal(response.status, 200);
      const { error } = await response.json();
      assert.equal(error?.code, -32602);
      assert.match(error.message, /\$\.args\.size/);
    }
    const { error } = await api.read("domain_call", creation({ ...request, size: excessiveSize }), true);
    assert.equal(error.code, "invalid_project_size");
    assert.match(error.message, /512×512×257.*67108864/);
    assert.deepEqual(await projectList(api), originalProjects);
    assert.deepEqual((await api.read("scene_state")).guards, before.guards);

    const args = { ...request, size: plotSize };
    const created = await api.read("domain_call", creation(args));
    assert.equal(created.status, "active");
    assert.equal((await sceneSize(api, plotSize)).projectId, created.targetId);
    const receipt = await api.read("edit_receipt", { opId: args.opId });
    assert.equal(receipt.status, "committed");
    assert.equal(receipt.resultRef, created.targetId);
    const replayed = await api.read("domain_call", creation(args));
    assert.equal(replayed.targetId, created.targetId);
    assert.equal(replayed.switched, false);
    for (const changed of [request, { ...args, size: { ...plotSize, length: 35 } }]) {
      assert.equal((await api.read("domain_call", creation(changed), true)).error.code, "op_id_conflict");
    }
    assert.equal((await projectList(api)).projects.filter(project => project.name === request.name).length, 1);

    await page.reload();
    await saved(page);
    api = await localWorkspace(page, base, request.name);
    assert.equal((await sceneSize(api, plotSize)).projectId, created.targetId);
    await button(page, "更多导出选项").click();
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
    const buffer = await readFile(await (await downloading).path());
    const archive = decodeProjectFile(buffer);
    assert.equal(archive.sourceProjectId, created.targetId);
    assert.deepEqual(archive.size, plotSize);
    assert.equal(SceneHistory.fromSnapshot(archive.snapshot).blockCount, 0);
    await page.getByLabel("选择蓝图或工程包").setInputFiles({ name: "Sized dock.voxelproj", mimeType: "application/octet-stream", buffer });
    await button(page, "作为独立副本打开").click();
    await saved(page);
    api = await localWorkspace(page, base, await page.locator("h1").innerText());
    assert.notEqual((await sceneSize(api, plotSize)).projectId, created.targetId);

    await plotWorkflows(page, api);
    for (const size of [{ width: 1, height: 1, length: 1 }, { width: 768, height: 1, length: 1 }, { ...excessiveSize, length: 256 }]) {
      const opId = crypto.randomUUID();
      const { guards } = await api.read("scene_state");
      const build = await api.read("domain_call", creation({ name: `Boundary ${size.width}×${size.height}×${size.length}`, opId, guards, size }));
      assert.equal((await sceneSize(api, size)).projectId, build.targetId);
    }
  } finally { await context.close(); }
}

async function plotWorkflows(page, api) {
  const custom = { instances: [{ id: "dock.layout", typeId: "layout", config: { scope: "exterior", guides: "plot" } }], edges: [] };
  const workflow = (action, args, expectedError = false) => api.read("domain_call", { domain: "workflow", action, args }, expectedError);
  const create = async (graph, expectedError = false) => workflow("create", { opId: crypto.randomUUID(),
    guards: (await api.read("scene_state")).guards, graph }, expectedError);
  const first = (await api.read("scene_state")).guards;
  await api.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: first,
    box: { from: { x: 1, y: 1, z: 1 }, to: { x: 2, y: 2, z: 2 } } } });
  await button(page, "锁定选区为写入范围").click();
  assert.match((await create(custom, true)).error.message, /没有覆盖整个 plot/);
  await button(page, "解除写入限制").click();
  await api.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(),
    guards: (await api.read("scene_state")).guards, clear: true } });

  for (const [graph, nodeId, name] of [[custom, "dock.layout"], [plannedWholeGraph(), "plan.plot", "whole_build"],
    [plannedShellGraph(), "plan.shell", "shell_then_interior"]]) {
    if (name) {
      const { guards } = await api.read("scene_state");
      await api.read("domain_call", creation({ opId: crypto.randomUUID(), name, guards, size: plotSize }));
    }
    const { run } = await create(graph);
    assert.equal(run.currentInstance, nodeId);
    const { run: described } = await workflow("get", {});
    assert.match(described.nodeContract.hint, /full current project.*size−1.*authored layout/);
    const { guards } = await api.read("scene_state");
    const result = await workflow("step", { opId: crypto.randomUUID(), guards, runId: run.runId,
      expectedRunVersion: run.runVersion, nodeId, action: "execute", compact: false, input: { macro: { front: "-x" } } });
    const { macro, requiredBounds } = result.run.artifacts[nodeId];
    assert.deepEqual(requiredBounds, plotSize);
    assert.equal(macro.front, "-x");
    assert.deepEqual(macro.guides, [{ guideId: "plot", name: "Plot", kind: "mass", boxes: [
      { min: { x: 0, y: 0, z: 0 }, max: { x: 43, y: 23, z: 35 } },
    ] }]);
    await sceneSize(api, plotSize);
  }
}

async function studioConstruction(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto(base);
    await saved(page);
    const cabin = await page.locator("h1").innerText();
    await button(page, "工程库").click();
    await button(page, "新建工程").click();
    await page.getByRole("dialog", { name: "新建工程" }).getByRole("textbox", { name: "名称" }).fill("Studio construction blank");
    await button(page, "创建工程").click();
    await saved(page);
    const api = await localWorkspace(page, base, "Studio construction blank");
    const blank = await sceneSize(api, defaultSize);
    const preview = (guards, expectedError = false) => api.read("domain_call", {
      domain: "construction", action: "preview_operations", args: { guards, opId: crypto.randomUUID(), label: "Outer pier",
        operations: [{ type: "set", from: { x: 22, y: 1, z: 1 }, block: "stone" }] },
    }, expectedError);
    const candidate = await preview(blank.guards);
    assert.deepEqual((await sceneSize(api, defaultSize)).guards, blank.guards);
    await api.read("edit_commit", { opId: crypto.randomUUID(), previewId: candidate.previewId });
    const grown = await api.read("scene_state");
    assert.equal(grown.projectId, blank.projectId);
    assert.equal(grown.revision, blank.revision + 1);
    assert.equal(grown.blockCount, 1);
    assert.deepEqual(grown.dimensions, { ...defaultSize, width: 23 });

    const cabinID = (await projectList(api)).projects.find(project => project.name === cabin).id;
    await api.read("domain_call", { domain: "project", action: "select", args: { id: cabinID, guards: grown.guards, opId: crypto.randomUUID() } });
    const fixed = await api.read("scene_state");
    assert.equal(fixed.projectId, cabinID);
    assert.equal((await preview(fixed.guards, true)).error.code, "position_outside_project");
    const intact = await api.read("scene_state");
    assert.deepEqual([intact.guards, intact.dimensions, intact.blockCount], [fixed.guards, fixed.dimensions, fixed.blockCount]);
  } finally { await context.close(); }
}

await withStudioBrowser(async (browser, base) => {
  await directCreation(browser);
  await sizedCreation(browser, base);
  await studioConstruction(browser, base);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(base);
  await saved(page);
  const original = await page.locator("h1").innerText();
  const api = await localWorkspace(page,base,original);
  async function guards() {
    const s = await api.read("scene_context");
    return { projectId: s.projectId, revision: s.revision, contextRevision: s.contextRevision };
  }
  const originalId = (await guards()).projectId;
  assert((await api.read("domain_call", { domain: "project", action: "list", args: {  } })).projects.some(p=>p.id===originalId && p.name===original));
  const advertised = await api.read("domain_describe", { domain: "project", action: "create" });
  assert.equal(advertised.effect, "durable");
  assert(advertised.inputSchema.properties.opId);
  assert(advertised.inputSchema.required.includes("opId"));
  const create = { guards: await guards(), name: "临时塔楼", opId: "project-tools:create-tower" };
  let reply = await api.read("domain_call", { domain: "project", action: "create", args: create });
  const created = reply.projectId;
  assert.notEqual(created, originalId);
  assert.equal(reply.targetId, created);
  assert.equal(reply.status, "active");
  await expect(page.getByRole("heading",{name:"临时塔楼",exact:true})).toBeVisible();
  assert.equal((await guards()).projectId,created);
  await sceneSize(api, defaultSize);
  const replay = await api.read("domain_call", { domain: "project", action: "create", args: create });
  assert.equal(replay.projectId, created);
  assert.equal(replay.switched, false);
  assert.equal((await api.read("domain_call", creation({ ...create, size: defaultSize }), true)).error.code, "op_id_conflict");
  assert((await api.read("domain_call", { domain: "project", action: "create", args: { ...create, name: "不同塔楼" } }, true)).error);
  const old = await guards();
  const renamed = await api.read("domain_call",{ domain: "project", action: "rename", args: { opId: crypto.randomUUID(), guards: old, name:"东塔" } });
  assert.equal(renamed.name,"东塔");
  const stale = await api.read("domain_call",{ domain: "project", action: "rename", args: { opId: crypto.randomUUID(), guards: old, name:"过期" } },true);
  assert(stale.error);
  const h = await api.read("domain_call", { domain: "history", action: "list", args: {  } });
  assert.equal(h.cursor,1);
  assert.equal(h.entries[0].beforeName,"临时塔楼");
  assert.equal(h.entries[0].afterName,"东塔");
  assert.equal((await api.read("domain_call",{ domain: "history", action: "list", args: { changeId:h.entries[0].id } })).total,0);
  await api.read("domain_call",{ domain: "history", action: "checkout", args: { opId: crypto.randomUUID(), guards: await guards(), position:0 } });
  await expect(page.getByRole("heading",{name:"临时塔楼",exact:true})).toBeVisible();
  await api.read("domain_call",{ domain: "history", action: "checkout", args: { opId: crypto.randomUUID(), guards: await guards(), position:1 } });
  await expect(page.getByRole("heading",{name:"东塔",exact:true})).toBeVisible();
  const at = {x:25,y:1,z:1};
  async function construct(label, block) {
    const before = await api.read("scene_state");
    const preview = await api.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: await guards(), label, operations: [{ type: "set", from: at, block }] } });
    assert.equal((await api.read("scene_state")).revision, before.revision);
    await api.read("edit_commit", { opId: crypto.randomUUID(), previewId: preview.previewId });
  }
  await construct("Eastern lintel", "pale_oak_log[axis=z]");
  const expanded = await api.read("scene_state");
  assert.equal(expanded.blockCount,1);
  assert(expanded.size.x >= 26);
  const history = await api.read("domain_call", { domain: "history", action: "list", args: {  } });
  const detail = await api.read("domain_call",{ domain: "history", action: "list", args: { changeId:history.entries.at(-1).id, limit:1 } });
  assert.deepEqual(detail.deltas,[{at,before:"air",after:"pale_oak_log[axis=z]"}]);
  const file = page.waitForEvent("download");
  const schem = await api.read("domain_call",{ domain: "project", action: "export", args: { revision: expanded.revision, opId: crypto.randomUUID(), format:"schem", version:"1.20", download:true } });
  const decoded = await decodeSchematic(await readFile(await (await file).path()));
  assert.equal(schem.version,"1.20");
  assert.equal(schem.replaced["pale_oak_log[axis=z]"],"minecraft:birch_log[axis=z]");
  assert.equal(decoded.sourceSpongeVersion,2);
  assert.deepEqual(decoded.offset,[25,1,1]);
  assert.equal(decoded.blocks[0].state,"minecraft:birch_log[axis=z]");
  for (const format of ["litematic","mcfunction","mcstructure","mcpack"]) {
    const exp = await api.read("domain_call",{ domain: "project", action: "export", args: { revision: expanded.revision, format } });
    assert(exp.bytes > 0);
  }
  const size = { width: 30, height: 16, length: 21 };
  const resize = { guards: expanded.guards, size, opId: "resize-tower" };
  const resizeDescription = await api.read("domain_describe", { domain: "project", action: "resize" });
  assert.equal(resizeDescription.effect, "durable");
  assert.deepEqual(resizeDescription.inputSchema.required, ["size", "opId", "guards"]);
  for (const [patch, code] of [
    [{ projectId: originalId }, "owner_mismatch"],
    [{ revision: expanded.revision - 1 }, "stale_guards"],
    [{ contextRevision: expanded.guards.contextRevision + 1 }, "stale_guards"],
  ]) {
    const refused = await api.read("domain_call", resizing({ ...resize, guards: { ...resize.guards, ...patch } }), true);
    assert.equal(refused.error.code, code);
    assert.equal((await api.read("edit_receipt", { opId: resize.opId })).status, "unknown");
  }
  assert.equal((await api.read("domain_call", resizing({ ...resize, size: excessiveSize }), true)).error.code, "invalid_project_size");
  const resized = await api.read("domain_call", resizing(resize));
  assert.deepEqual(resized, { projectId: created, name: "东塔", revision: expanded.revision + 1, switched: false,
    history: { cursor: 2, length: 2 }, previousSize: expanded.dimensions, size, changed: true });
  const fresh = await api.read("scene_state");
  const freshContext = await api.read("scene_context");
  assert.deepEqual(fresh.dimensions, size);
  assert.deepEqual(fresh.size, { x: 30, y: 16, z: 21 });
  assert.equal(fresh.blockCount, 1);
  assert.deepEqual(fresh.guards, { projectId: freshContext.projectId, revision: freshContext.revision, contextRevision: freshContext.contextRevision });
  assert.equal(fresh.revision, resized.revision);
  await expect(page.getByText("本机 MCP 已就绪", { exact: true })).toBeVisible();
  const receipt = await api.read("edit_receipt", { opId: resize.opId });
  assert.deepEqual(receipt, { opId: resize.opId, projectId: created, action: "project.resize", scope: "durable", status: "committed",
    before: expanded.revision, after: resized.revision, replayed: false });

  const noop = { guards: fresh.guards, size, opId: "resize-tower-noop" };
  assert.deepEqual(await api.read("domain_call", resizing(noop)), { ...resized, previousSize: size, changed: false });
  assert.deepEqual(await api.read("edit_receipt", { opId: noop.opId }), { ...receipt, opId: noop.opId, before: resized.revision });
  await page.reload();
  await localWorkspace(page, base, "东塔");
  assert.deepEqual(await api.read("edit_receipt", { opId: resize.opId }), receipt);
  assert.deepEqual(await api.read("domain_call", resizing(resize)), resized);
  const oldGuards = await api.read("domain_call", resizing({ ...resize, opId: crypto.randomUUID() }), true);
  assert.equal(oldGuards.error.code, "stale_guards");
  assert.equal((await api.read("scene_state")).revision, resized.revision);
  await api.read("domain_call",{ domain: "history", action: "checkout", args: { opId: crypto.randomUUID(), guards: await guards(), position:1 } });
  const checkedOut = await sceneSize(api, size);
  assert.equal(checkedOut.revision, resized.revision + 1);
  const shrink = { guards: checkedOut.guards, size: defaultSize, opId: "resize-shrink-tower" };
  const clipped = await api.read("domain_call", resizing(shrink), true);
  assert.deepEqual(clipped.error, { code: "project_resize_would_clip", message: clipped.error.message,
    minimumSize: { width: 26, height: 2, length: 2 }, requestedSize: defaultSize, occupiedBounds: null, blockedBy: ["history"] });
  assert.match(clipped.error.message, /X=25.*position 2/);
  assert.equal((await api.read("edit_receipt", { opId: shrink.opId })).status, "unknown");
  assert.deepEqual(await api.read("domain_call", resizing(resize)), resized);
  assert.equal((await api.read("domain_call", resizing({ ...resize, guards: checkedOut.guards }), true)).error.code, "op_id_conflict");
  const colliding = { domain: "project", action: "rename", args: { opId: resize.opId, guards: checkedOut.guards, name: "Different action" } };
  assert.equal((await api.read("domain_call", colliding, true)).error.code, "op_id_conflict");
  const corrected = await api.read("domain_call", resizing({ ...shrink, size }));
  assert.deepEqual([corrected.changed, corrected.revision], [false, checkedOut.revision]);
  await construct("Different branch", "stone");
  const branches = (await api.read("domain_call", { domain: "project", action: "list", args: {  } })).projects.filter(p=>p.name.includes("历史分支"));
  assert.equal(branches.length,1);
  const select = { domain: "project", action: "select", args: { opId: "select-history-branch", guards: await guards(), id: branches[0].id } };
  await api.read("domain_call", select);
  const preserved = await api.read("scene_state");
  assert.equal((await api.read("edit_receipt", { opId: select.args.opId })).resultRef, branches[0].id);
  const selectedAgain = await api.read("domain_call", select);
  assert.equal(selectedAgain.switched, false);
  assert.equal(selectedAgain.projectId, branches[0].id);
  const detached = await api.read("domain_call", { domain: "project", action: "create", args: create }, true);
  assert.equal(detached.error.code, "owner_mismatch");
  assert.equal((await guards()).projectId, branches[0].id);
  const inBranch = await api.read("scene_read_blocks",{ revision: preserved.revision, box:{from:at,to:at} });
  assert.equal(inBranch.blocks[0][3],"pale_oak_log[axis=z]");
  const registrationChanges = [];
  const monitor = request => {
    if ([base + "/studio/connect", base + "/studio/close"].includes(request.url())) registrationChanges.push(request.url());
  };
  page.on("request", monitor);
  page.once("dialog", dialog => dialog.dismiss());
  const cancelled = await api.read("domain_call", { domain: "project", action: "delete", args: {
    opId: crypto.randomUUID(), guards: preserved.guards, id: preserved.projectId, name: branches[0].name,
  } });
  assert.deepEqual(cancelled, { deleted: false, projectId: preserved.projectId });
  assert.deepEqual((await api.read("scene_state")).guards, preserved.guards);
  assert.deepEqual(registrationChanges, []);
  page.off("request", monitor);
  await api.read("domain_call",{ domain: "project", action: "select", args: { opId: crypto.randomUUID(), guards: await guards(), id:originalId } });
  await expect(page.getByRole("heading",{name:original,exact:true})).toBeVisible();
  const g = await guards();
  const exp = await api.read("domain_call",{ domain: "project", action: "export", args: { revision: g.revision, format:"json" } });
  assert.equal(exp.format,"json");
  assert(JSON.parse(exp.text));
  await button(page,"三维视图").click();
  const render = await api.call("scene_render",{ revision: g.revision, source: "viewport" });
  assert(render.content.some(item=>item.type==="image" && item.mimeType==="image/png" && item.data.startsWith("iVBORw0K")));
  assert((await api.read("domain_call",{ domain: "project", action: "delete", args: { opId: crypto.randomUUID(), guards: await guards(), id:created, name:"错误名" } },true)).error);
  page.once("dialog",d=>d.accept());
  reply = await api.read("domain_call",{ domain: "project", action: "delete", args: { opId: crypto.randomUUID(), guards: await guards(), id:created, name:"东塔" } });
  assert(reply.deleted);
  assert.deepEqual(await api.read("domain_call", { domain: "project", action: "create", args: create }), { targetId: created, status: "deleted", switched: false });
  assert(!(await api.read("domain_call", { domain: "project", action: "list", args: {  } })).projects.some(p=>p.id===created));
  console.log("Local MCP passed project sizing, resize receipts after refresh, select replay, cancellation, portable round-trip and plot planning.");
});

await writeVerifyMarker(import.meta.url);
