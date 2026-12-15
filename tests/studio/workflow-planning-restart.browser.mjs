import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { projectSnapshot } from "../../apps/studio/src/projectPersistenceProtocol.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { plannedShellGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { localWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const referenceId = "photo.style";
const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } };
const macro = { front: "+z", storeys: [], guides: [{ guideId: "main", name: "Main hall", kind: "mass", boxes: [bounds] }] };

function authoredGraph() {
  const graph = structuredClone(plannedShellGraph());
  graph.instances.find(node => node.id === "plan.shell").config.guides = "authored";
  graph.instances.unshift({ id: referenceId, typeId: "reference", config: { mode: "style" } },
    { id: "brief.source", typeId: "brief", config: {} }, { id: "palette.source", typeId: "palette", config: {} });
  graph.edges.push(
    { from: referenceId, to: "brief.source", type: "STYLE_REFERENCE" },
    { from: "brief.source", to: "palette.source", type: "SEMANTIC_PLAN" },
    { from: "palette.source", to: "plan.shell", type: "ROLE_PALETTE" },
    { from: "review.interior", to: "plan.shell", type: "INSPECTION_REPORT" },
  );
  return graph;
}

async function storedState(page, projectId) {
  const { run, tables, ...project } = await page.evaluate(async id => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const stores = ["projects", "projectBases", "projectEdits", "workflowRuns", "workflowReceipts", "projectCommitReceipts"];
      const tx = db.transaction(stores, "readonly");
      const rows = await Promise.all(stores.map(name => read(tx.objectStore(name).getAll())));
      const [heads, bases, allEdits, runs] = rows;
      const head = heads.find(row => row.id === id);
      const base = bases.find(row => row.baseId === head.baseId);
      const edits = allEdits.filter(row => row.baseId === head.baseId);
      const run = runs.find(row => row.id === id);
      // Compare persisted values, including binary data and both kinds of receipt.
      const tables = Object.fromEntries(stores.map((name, index) => [name, JSON.stringify(rows[index], (_, value) =>
        value instanceof ArrayBuffer ? Array.from(new Uint8Array(value)) :
          ArrayBuffer.isView(value) ? Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) : value)]));
      return { head, base, edits, run, tables };
    } finally {
      db.close();
    }
  }, projectId);
  const history = SceneHistory.fromSnapshot(projectSnapshot(project));
  return { run, tables, project, scene: history.workflowState(), blocks: history.blocks() };
}

function blockAt(blocks, x, y, z) {
  return blocks.find(block => block.x === x && block.y === y && block.z === z)?.state;
}

function assertCommittedScene(state) {
  const { run: row, scene, blocks, project } = state;
  const shell = row.execution.accepted["review.shell"];
  const interior = row.execution.accepted["review.interior"];
  const history = row.execution.history;
  assert.equal(row.shellMarker, shell.marker);
  assert.equal(scene.shellLock.baseMarker, shell.marker);
  assert.equal(row.run.baseMarker, interior.marker);
  assert.notEqual(shell.marker, interior.marker);
  assert.deepEqual(scene.shellLock.partIds.toSorted(), ["floor", "old-beam"]);
  assert.deepEqual(scene.ownership.map(owner => owner.partId).sort(), ["bench", "floor", "old-beam", "table"]);
  assert.deepEqual(history.filter(entry => entry.nodeId.startsWith("review.")).map(entry => [entry.nodeId, entry.marker]), [
    ["review.shell", shell.marker], ["review.interior", interior.marker],
  ]);
  for (const entry of history) {
    assert.equal(project.edits.find(edit => edit.position === entry.position)?.meta?.marker, entry.marker);
  }
  assert.equal(project.head.cursor, history.at(-1).position);
  assert.equal(project.head.generation, interior.generation);
  assert.equal(blocks.length, 39);
  assert.equal(blockAt(blocks, 0, 0, 0), "minecraft:stone");
  assert.equal(blockAt(blocks, 5, 1, 0), "minecraft:oak_planks");
  assert.equal(blockAt(blocks, 1, 1, 1), "minecraft:stone");
  assert.equal(blockAt(blocks, 2, 1, 2), "minecraft:birch_planks");
  assert.equal(blockAt(blocks, 2, 1, 1), undefined);
}

async function exercise(browser, base, authored) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const title = authored ? "Authored planning restart" : "Plot planning restart";
    await page.route("https://piston-data.mojang.com/**", route => route.abort());
    await page.goto(base);
    await saved(page);
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
    await button(page, "创建工程").click();
    await saved(page);
    let api = await localWorkspace(page, base, title);

    const readRun = () => api.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const guards = async () => {
      return (await api.read("scene_context")).guards;
    };
    const stepArgs = async (nodeId, action, input, current) => {
      const { run } = current ?? await readRun();
      return { guards: await guards(), runId: run.runId, expectedRunVersion: run.runVersion,
        nodeId, action, compact: false, opId: randomUUID(), ...(input && { input }) };
    };
    const execute = async (nodeId, input) => {
      const args = await stepArgs(nodeId, "execute", input);
      const receipt = await api.read("domain_call", { domain: "workflow", action: "step", args: args });
      assert.notEqual(receipt.run.nodes[nodeId].status, "failed", receipt.run.nodes[nodeId].error);
      return { args, receipt };
    };
    const stage = id => page.locator(`[data-workflow-node="${id}"]`);
    const status = (id, value) => expect(stage(id)).toHaveAttribute("data-workflow-status", value);
    const approve = async (id, label) => {
      await status(id, "awaiting_review");
      await button(stage(id), label).click();
      await status(id, "succeeded");
      await saved(page);
    };
    const rerunCommand = (run, id) => run.availableCommands.some(command => command.nodeId === id && command.action === "rerun");

    const initial = await guards();
    await api.read("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards: initial, humanApproval: true, graph: authored ? authoredGraph() : plannedShellGraph() } });
    const nav = page.getByRole("navigation", { name: "工作室导航" });
    await button(nav, "工作流画板").click();
    let originalReference;
    if (authored) {
      const image = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 16;
        return canvas.toDataURL().split(",")[1];
      });
      const { run: draft } = await readRun();
      await api.read("domain_call", { domain: "workflow", action: "attach_reference", args: { guards: await guards(), runId: draft.runId, expectedRunVersion: draft.runVersion, opId: randomUUID(), image: { base64: image, facing: "front" } } });
      const ready = await readRun();
      const input = ready.run.nodeContract.exampleInput;
      assert.equal(input.operation, "reference");
      const args = await stepArgs(referenceId, "configure", input, ready);
      originalReference = { args, receipt: await api.read("domain_call", { domain: "workflow", action: "step", args: args }) };
      await execute("brief.source", { plan: { brief: "A room", style: "plain", components: ["wall"], roles: ["@stone"] } });
      await execute("palette.source", { bindings: { "@stone": "minecraft:stone" } });
    }

    const planShell = async () => {
      await execute("plan.shell", authored ? { macro } : {});
      await approve("plan.shell", authored ? "继续" : "确认地块规划");
    };
    await planShell();
    assert.equal(rerunCommand((await readRun()).run, "plan.shell"), true, "the layout is rerunnable before construction");
    await button(stage("plan.shell"), "重跑").click();
    await status("plan.shell", "ready");
    await saved(page);
    await planShell();
    const guide = authored ? { guideId: "main" } : {};
    await execute("build.shell", { jobs: [
      { ...guide, partId: "floor", code: 'voxel.box(0,0,0,5,0,5,"stone")' },
      { ...guide, partId: "old-beam", code: 'voxel.block(5,1,0,"oak_planks")' },
    ] });
    const shellInspection = await execute("review.shell");
    await approve("review.shell", "批准");
    const projectId = initial.projectId;
    const shell = await storedState(page, projectId);
    const roomBounds = shell.scene.macro.guides.find(guide => guide.kind === "mass").boxes[0];
    const entry = { x: 2, y: 1, z: roomBounds.max.z };
    await execute("plan.rooms", { interior: {
      baseMarker: shell.scene.shellLock.baseMarker, entry,
      guides: [{ guideId: "room", name: "Room", kind: "room", boxes: [roomBounds] }],
      portals: [{ portalId: "in", from: "room", to: "outside", position: entry, facing: "+z" }],
      clearances: [], mechanicalAxes: [], permits: [],
    } });
    await approve("plan.rooms", "继续");
    await execute("build.interior", { jobs: [
      { partId: "bench", guideId: "room", code: 'voxel.block(1,1,1,"stone")' },
      { partId: "table", guideId: "room", code: 'voxel.block(2,1,2,"birch_planks")' },
    ] });
    await execute("review.interior");
    await approve("review.interior", "批准");

    const current = await readRun();
    assert.equal(current.status, "succeeded");
    const before = await storedState(page, projectId);
    assertCommittedScene(before);
    assert.deepEqual(before.scene.shellLock, shell.scene.shellLock);
    const targets = authored ? ["brief.source", "palette.source", "plan.shell"] : ["plan.shell"];
    for (const id of targets) {
      await status(id, "succeeded");
      const advertised = rerunCommand(current.run, id);
      const buttons = await stage(id).getByRole("button", { name: /^(?:重跑|重试|中止并重跑)$/, includeHidden: true }).count();
      const args = await stepArgs(id, "rerun", { feedback: "Replace the planning output" }, current);
      const result = await api.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: args } });
      assert.deepEqual({ advertised, buttons, rejected: Boolean(result.isError) },
        { advertised: false, buttons: 0, rejected: true }, `${id} restart after both reviews committed`);
      const { message } = result.structuredContent.error;
      assert.match(message, /committed construction/i);
      assert.match(message, /partIds/);
      assert.match(message, /roll\s*back/i);
      assert.deepEqual(await storedState(page, projectId), before, `${id} rejection must leave no saved writes`);
    }

    // Both old guards predate the scene commits. The local owner can replay the durable effects.
    assert.equal((await api.read("edit_receipt", { opId: shellInspection.args.opId })).status, "committed");
    assert.deepEqual(await api.read("domain_call", { domain: "workflow", action: "step", args: shellInspection.args }), shellInspection.receipt);
    if (originalReference) {
      assert.deepEqual(await api.read("domain_call", { domain: "workflow", action: "step", args: originalReference.args }), originalReference.receipt);
    }
    await page.reload();
    await saved(page);
    api = await localWorkspace(page, base, title);
    assert.equal((await api.read("edit_receipt", { opId: shellInspection.args.opId })).status, "committed");
    assert.deepEqual(await api.read("domain_call", { domain: "workflow", action: "step", args: shellInspection.args }), shellInspection.receipt);
    const staleInspection = { ...shellInspection.args, opId: crypto.randomUUID() };
    assert.equal((await api.read("domain_call", { domain: "workflow", action: "step", args: staleInspection }, true)).error.code, "stale_guards");
    assert.deepEqual(await storedState(page, projectId), before);
    if (originalReference) {
      const locked = await readRun();
      assert.equal(locked.run.availableCommands.some(command => command.nodeId === referenceId && command.operation === "reference"), false);
      assert.equal(rerunCommand(locked.run, "build.interior"), true);
      const preparedRerun = await stepArgs("build.interior", "rerun", { partIds: ["bench"] }, locked);
      const same = originalReference.args.input;
      const changed = structuredClone(same);
      changed.pack.references[0].source = "Changed reference description";
      for (const input of [changed, same]) {
        const args = await stepArgs(referenceId, "configure", input, locked);
        const denied = await api.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "step", args: args } });
        assert.equal(denied.isError, true, `fresh opId with ${input === same ? "identical" : "changed"} reference content`);
        assert.match(denied.structuredContent.error.message, /applied workflow output|committed construction/i);
        assert.deepEqual(await readRun(), locked);
        assert.deepEqual(await storedState(page, projectId), before);
      }
      assert.ok(originalReference.args.expectedRunVersion < preparedRerun.expectedRunVersion);
      assert.ok(originalReference.args.guards.revision < preparedRerun.guards.revision);
      assert.equal((await api.read("edit_receipt", { opId: originalReference.args.opId })).status, "committed");
      assert.deepEqual(await api.read("domain_call", { domain: "workflow", action: "step", args: originalReference.args }), originalReference.receipt);
      const staleReference = { ...originalReference.args, opId: crypto.randomUUID() };
      assert.equal((await api.read("domain_call", { domain: "workflow", action: "step", args: staleReference }, true)).error.code, "stale_guards");
      assert.deepEqual(await storedState(page, projectId), before);
      const resumed = await api.read("domain_call", { domain: "workflow", action: "step", args: preparedRerun });
      assert.equal(resumed.run.nodes["build.interior"].status, "ready");
      assert.deepEqual(resumed.run.nodes["build.interior"].stalePartIds, ["bench"]);

      const replacement = await execute("build.interior", { jobs: [
        { partId: "bench", guideId: "room", code: 'voxel.block(1,1,1,"bricks")' },
      ] });
      assert.deepEqual(replacement.receipt.run.artifacts["build.interior"].candidate.affectedPartIds, ["bench"]);
      await execute("review.interior");
      await page.reload();
      await saved(page);
      await button(nav, "工作流画板").click();
      await approve("review.interior", "批准");

      await page.reload();
      await saved(page);
      const repaired = await storedState(page, projectId);
      const table = before.scene.ownership.find(owner => owner.partId === "table");
      assert.ok(table?.spans.length);
      assert.deepEqual(repaired.scene.ownership.find(owner => owner.partId === "table"), table);
      assert.deepEqual(repaired.scene.shellLock, before.scene.shellLock);
      assert.equal(repaired.blocks.length, 39);
      assert.equal(blockAt(repaired.blocks, 1, 1, 1), "minecraft:bricks");
      assert.equal(blockAt(repaired.blocks, 2, 1, 2), "minecraft:birch_planks");

      await button(nav, "工作流画板").click();
      await button(stage("review.interior"), "回退").click();
      await expect.poll(async () => (await storedState(page, projectId)).blocks.length).toBe(37);
      await page.reload();
      await saved(page);
      const rolledBack = await storedState(page, projectId);
      assert.equal(rolledBack.blocks.length, 37);
      assert.equal(blockAt(rolledBack.blocks, 1, 1, 1), undefined);
      assert.equal(blockAt(rolledBack.blocks, 2, 1, 2), undefined);
      assert.equal(blockAt(rolledBack.blocks, 5, 1, 0), "minecraft:oak_planks");
      assert.deepEqual(rolledBack.blocks, shell.blocks);
      assert.deepEqual(rolledBack.scene.ownership, shell.scene.ownership);
      assert.deepEqual(rolledBack.scene.shellLock, shell.scene.shellLock);
    }
  } finally {
    await context.close();
  }
}

test("packaged Board planning restarts preserve committed construction", async t => {
  await withStudioBrowser(async (browser, base) => {
    await t.test("built-in plot plan.shell", () => exercise(browser, base, false));
    await t.test("authored brief, palette, plan.shell and style reference", () => exercise(browser, base, true));
  });
});
