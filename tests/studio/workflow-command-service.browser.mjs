import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptedShell } from "./workflow-replica-fixture.mjs";
import { sandbox } from "./workflow-service-harness.mjs";
import { templateProfile } from "../../packages/mod-resources/src/template-profiles.ts";

import { houseSize, houseDelivery, houseMacro, houseJobs, stairBeam, repairedLintel } from "./workflow-walk-house.mjs";

test("a changed full-block tag expires the pending candidate and changes its rebuilt surface", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 4, height: 3, length: 4 }, false, []);
    const catalog = tags => ({ "workshop:beam": { states: {}, tags } });
    scope.blockCatalog = catalog(["full"]);
    await create(plannedWholeGraph(), { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    const job = { partId: "beam", code: 'voxel.block(0,0,0,"workshop:beam"); voxel.scatterOnSurfaces({min:{x:0,y:1,z:0},max:{x:0,y:1,z:0}},["torch"]);' };
    const draft = async () => {
      await step("build.whole", "execute", { jobs: [job] });
      return (await persisted()).artifacts["build.whole"].candidate;
    };
    const supported = await draft();
    await step("review.finish");
    scope.blockCatalog = catalog([]);
    const denial = await approve("review.finish").then(() => null, error => error.message);
    const before = read().blocks;
    await step("build.whole", "rerun");
    const rebuilt = await draft();
    await step("review.finish");
    await approve("review.finish");
    return { supported, denial, before, rebuilt, after: read().blocks };
  });
  assert.match(result.denial, /catalog|outdated|stale|changed/i);
  assert.deepEqual(result.before, []);
  assert.notEqual(result.supported.catalogHash, result.rebuilt.catalogHash);
  assert.deepEqual(result.supported.changes.map(block => block.state), ["workshop:beam", "minecraft:torch"]);
  assert.deepEqual(result.after, [{ x: 0, y: 0, z: 0, state: "workshop:beam" }]);
});

test("command discovery and dispatch use the active graph and plot review config", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 6, height: 6, length: 6 }, false, []);
    await create(plannedWholeGraph(), { humanApproval: true });
    await step("plan.plot");
    const user = (await invoke("workflow.get", {}, "user")).run;
    const provider = (await invoke("workflow.get", {}, "provider")).run;
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const namedGate = await reject(step("plan.plot", "approve", { operation: "G1" }, "user"));
    const beforeRefusal = { run: await persisted(), scene: read() };
    const agentApproval = await step("plan.plot", "approve", {}, "provider");
    const afterRefusal = { run: await persisted(), scene: read() };
    await approve("plan.plot");
    await step("build.whole", "execute", { jobs: [{ partId: "floor", code: 'voxel.block(1,0,1,"stone")' }] });
    await step("review.finish");
    const approval = await args("review.finish", "approve");
    const before = read().timeline.position;
    const committed = await invoke("workflow.step", approval, "user");
    const replayed = await invoke("workflow.step", approval, "user");
    const after = read().timeline.position;
    return { user, provider, namedGate, agentApproval, beforeRefusal, afterRefusal, before, after, committed, replayed,
      locks: [scene().shellLock ?? null, scene().scopeLock ?? null], blocks: read().blocks.length };
  });
  const members = result.user.instances.map(instance => instance.id);
  assert.deepEqual(members, ["plan.plot", "build.whole", "review.finish"]);
  for (const { nodeId } of result.user.availableCommands) assert.ok(members.includes(nodeId));
  assert.ok(result.user.availableCommands.some(({ nodeId, action }) => nodeId === "plan.plot" && action === "approve"));
  assert.ok(!result.provider.availableCommands.some(({ action }) => action === "approve"));
  assert.match(result.namedGate, /Unknown workflow operation/);
  assert.match(result.agentApproval.error.message, /Only the Studio user/);
  assert.equal(result.agentApproval.stopReason.code, "human_gate");
  assert.equal(result.agentApproval.error.recovery.retryable, false);
  assert.equal(result.agentApproval.error.recovery.expectedRunVersion, result.provider.runVersion);
  assert.deepEqual(result.agentApproval.run.availableCommands, result.provider.availableCommands);
  assert.deepEqual(result.beforeRefusal, result.afterRefusal);
  assert.equal(result.after - result.before, 1);
  assert.deepEqual(result.replayed, result.committed);
  assert.deepEqual(result.locks, [null, null]);
  assert.equal(result.blocks, 1);
});

test("compact review and terminal receipts retain view IDs and cross-node changes", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 6, height: 6, length: 6 }, false, []);
    await create(plannedWholeGraph(), { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    const small = caller => invoke("workflow.get", { compact: true }, caller);
    const run = async (state, command, input, caller) => {
      const { projectId, revision, contextRevision } = state.guards;
      return invoke("workflow.step", { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision,
        runId: state.run.runId, expectedRunVersion: state.run.runVersion, ...command, input,
        compact: true, opId: crypto.randomUUID() }, caller);
    };
    const command = (state, nodeId, action, operation) => {
      const result = state.run.availableCommands.find(row => row.nodeId === nodeId && row.action === action && row.operation === operation);
      if (!result) throw Error("No command " + action + " for " + nodeId);
      const { operation: _operation, ...step } = result;
      return step;
    };
    const start = await small("mcp");
    const built = await run(start, command(start, "build.whole", "execute"), {
      jobs: [{ partId: "floor", code: 'voxel.block(1,0,1,"stone")' }],
    }, "mcp");
    const reviewed = await run(built, command(built, "review.finish", "execute"), built.run.nodeContract.exampleInput, "mcp");
    const [full, mcpRead, providerRead, userRead] = await Promise.all([
      invoke("workflow.get"), small("mcp"), small("provider"), small("user"),
    ]);
    const { candidateId, viewIds } = reviewed.review;
    const view = await invoke("workflow.view", { runId: reviewed.run.runId, candidateId, viewId: viewIds[0] });
    const approved = await run(userRead, command(userRead, "review.finish", "approve"), { candidateId }, "user");
    const terminal = await small("user");
    const rerun = await run(terminal, command(terminal, "build.whole", "rerun"), { partIds: ["floor"] }, "user");
    const rolled = await run(rerun, command(rerun, "build.whole", "rollback"), {}, "user");
    return { built, reviewed, full, mcpRead, providerRead, userRead, view, approved, terminal, rerun, rolled };
  });
  const { built, reviewed, full, mcpRead, providerRead, userRead, view, approved, terminal, rerun, rolled } = result;
  const report = full.run.artifacts["review.finish"].report;
  assert.equal(built.review, undefined);
  assert.equal(reviewed.delta.fromRunVersion, built.run.runVersion);
  assert.equal(reviewed.delta.toRunVersion, built.run.runVersion + 2);
  assert.equal(reviewed.review.candidateId, report.candidateId);
  assert.equal(view.candidateId, reviewed.review.candidateId);
  assert.ok(reviewed.review.viewIds.includes(view.viewId));
  assert.deepEqual(reviewed.review.viewIds, report.views.map(view => view.viewId));
  assert.deepEqual(reviewed.review.verdict, report.verdict);
  assert.deepEqual(reviewed.review, mcpRead.review);
  assert.deepEqual(providerRead.run.availableCommands, full.run.availableCommands);
  assert.deepEqual(mcpRead.run.nodeContract, full.run.nodeContract);
  assert.ok(userRead.run.availableCommands.some(command => command.action === "rollback"));
  assert.equal(approved.run.currentInstance, null);
  assert.equal(approved.run.currentNode, null);
  assert.equal(approved.run.nodeContract, null);
  assert.deepEqual(approved.run, JSON.parse(JSON.stringify(terminal.run)));
  assert.ok(approved.delta.changedNodes.some(node => node.id === "build.whole" && node.status === "succeeded"));
  assert.equal(approved.review.candidateId, reviewed.review.candidateId);
  assert.equal(terminal.review, undefined);
  assert.equal(rerun.run.currentInstance, "build.whole");
  assert.ok(rerun.delta.changedNodes.some(node => node.id === "build.whole"));
  assert.ok(rerun.delta.removedArtifactNodeIds?.includes("review.finish") || rerun.delta.changedArtifactNodeIds?.includes("review.finish"),
    JSON.stringify(rerun.delta));
  assert.equal(rolled.delta.action, "rollback");
  assert.equal(rolled.delta.fromRunVersion, rerun.run.runVersion);
  const forbidden = new Set(["_links", "graph", "instances", "connections", "nodes", "artifacts", "protocol", "views", "eye", "image"]);
  const nested = value => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.ok(!forbidden.has(key), key);
      nested(child);
    }
  };
  for (const response of [built, reviewed, mcpRead, approved, terminal, rerun, rolled]) nested(response);
});

test("the provider retains the full node contract when the model requests a compact receipt", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { runWorkflowWithProvider } = await import("/src/agentWorkflowProvider.ts");
    await seed({ width: 6, height: 6, length: 6 }, false, []);
    await create(plannedWholeGraph(), { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    await step("build.whole", "execute", { jobs: [{ partId: "floor", code: 'voxel.block(1,0,1,"stone")' }] });
    const sent = [];
    let committed, projected;
    const network = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/chat/completions")) return network(url, options);
      const { messages } = JSON.parse(options.body);
      const { workflow, context, nodeId } = JSON.parse(messages.find(message => message.role === "user").content);
      const { runId, runVersion, instances } = workflow.run;
      sent.push({ runVersion, nodeId, membership: instances.map(({ id }) => id), hadToolResult: messages.some(row => row.role === "tool") });
      if (sent.length > 1) {
        const tool = messages.find(row => row.role === "tool");
        projected = tool && JSON.parse(tool.content);
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: "Reviewed floor" } }] });
      }
      const args = { runId, expectedRunVersion: runVersion, opId: "provider-compact", nodeId, action: "execute", compact: true,
        guards: { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision } };
      const calls = [{ id: "inspect", type: "function", function: { name: "domain_call",
        arguments: JSON.stringify({ domain: "workflow", action: "step", args }) } }];
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: calls } }] });
    };
    try {
      const outcome = await runWorkflowWithProvider({ kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" },
        "Review the finished floor", { context: read, allowImages: true, read: () => { throw Error("Unexpected read"); },
          call: async (tool, input, caller, signal) => {
            const result = await invoke(tool, input, caller, signal);
            if (tool === "workflow.step") {
              if (input.compact !== false) throw new Error("The provider must request the full contract.");
              committed = result;
            }
            return result;
          },
        }, new AbortController().signal);
      return { outcome, sent, committed, projected };
    } finally { window.fetch = network; }
  });
  assert.equal(result.outcome.message, "Reviewed floor");
  assert.equal(result.sent.length, 2);
  assert.equal(result.committed.run.runVersion, result.sent[0].runVersion + 2);
  assert.equal(result.projected.run.runVersion, result.committed.run.runVersion);
  assert.deepEqual(result.projected.run.nodeContract, result.committed.run.nodeContract);
  for (const { nodeId, membership } of result.sent) {
    assert.equal(nodeId, "review.finish");
    assert.deepEqual(membership, ["plan.plot", "build.whole", "review.finish"]);
  }
  assert.equal(result.sent[0].hadToolResult, false);
  assert.equal(result.sent[1].hadToolResult, true);
});

test("whole_build roof repair restores the buried wall and round-trips the untouched Copycats+ entity bytes", async t => {
  const { page } = await sandbox(t);
  const byte = "copycats:copycat_byte", profile = templateProfile(byte);
  const states = { ...profile.properties };
  for (const { key, position } of profile.slots) if (position) states[key] = ["false", "true"];
  const catalog = { [byte]: { states, defaults: Object.fromEntries(Object.entries(states).map(([key, values]) => [key, values[0]])) } };
  const result = await page.evaluate(async ({ catalog, byte }) => {
    const { loadProject } = await import("/src/storage.ts");
    scope.blockCatalog = catalog;
    scope.templateDataVersion = 3465;
    await seed({ width: 6, height: 6, length: 6 }, false, []);
    await create(plannedWholeGraph());
    await step("plan.plot"); await approve("plan.plot");
    const wall = { partId: "wall", code: 'voxel.box(1,0,2,3,2,2,"oak_planks");voxel.template(0,0,0,' +
      JSON.stringify({ state: byte, cells: { bottom_northwest: { enabled: true, material: "minecraft:oak_log[axis=x]" } } }) + ')' };
    const roof = x => ({ partId: "roof", code: 'voxel.scope("plot",{priority:5},()=>voxel.box(' +
      [x,2,2,x+2,2,2].join(",") + ',"stone_bricks"))' });
    const badSlot = { partId: "roof", code: 'voxel.template(1,0,1,' +
      JSON.stringify({ state: byte, cells: { missing_slot: { enabled: true } } }) + ')' };
    const failed = await fullStep("build.whole", "execute", { jobs: [wall, badSlot] });
    const clean = { count: read().blocks.length, owners: scene().ownership, hasCandidate: !!(await persisted()).artifacts["build.whole"] };
    await step("build.whole", "rerun");
    async function build(jobs) {
      const built = await fullStep("build.whole", "execute", { jobs });
      if (built.run.nodes["build.whole"].error) throw new Error(built.run.nodes["build.whole"].error);
      const inspected = await fullStep("review.finish");
      await step("review.finish", "approve", { candidateId: inspected.run.artifacts["review.finish"].report.candidateId }, "user");
      await reload();
    }
    await build([wall, roof(1)]);
    const original = read().blocks, firstOwnership = scene().ownership;
    await step("build.whole", "rerun", { partIds: ["roof"] });
    await build([roof(3)]);
    const history = SceneHistory.fromSnapshot((await loadProject(read().projectId)).snapshot);
    const snapshot = () => ({ entity: Array.from(history.blockAt({ x: 0, y: 0, z: 0 }).entity),
      cell: history.blockAt({ x: 1, y: 2, z: 2 }).state, owners: history.workflowState().ownership, blocks: history.blocks() });
    const repaired = snapshot();
    history.undo();
    const undone = snapshot();
    history.redo();
    return { error: failed.run.nodes["build.whole"].error, clean, original, firstOwnership, repaired, undone, redone: snapshot() };
  }, { catalog, byte });
  assert.match(result.error, /slot/);
  assert.deepEqual(result.clean, { count: 0, owners: [], hasCandidate: false });
  assert.equal(result.undone.cell, "minecraft:stone_bricks");
  assert.equal(result.repaired.cell, "minecraft:oak_planks");
  assert.ok(result.repaired.entity.length > 0);
  assert.deepEqual(result.repaired.entity, result.undone.entity);
  assert.deepEqual(result.undone.blocks, result.original);
  assert.deepEqual(result.undone.owners, result.firstOwnership);
  assert.deepEqual(result.redone, result.repaired);
});

test("whole_build admission checks the full live plot and gates only new runs", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const graph = plannedWholeGraph();
    const start = () => create(graph, { humanApproval: true });
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const size = { width: 3, height: 3, length: 3 };
    await seed(size, true, []);
    scope.writeRange = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 2, z: 2 } };
    const narrow = await reject(start());
    scope.writeRange = null;
    scope.canvasMask = new Set();
    for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) for (let z = 0; z < 3; z++) scope.canvasMask.add([x,y,z].join(","));
    scope.canvasMask.delete("1,1,1");
    scope.canvasMask.add("3,1,1");
    const hole = await reject(start());
    delete scope.canvasMask;
    const authored = await create(authoredShellGraph({ interior: false }), { humanApproval: true });
    const switchTo = await reject(step("plan.shell", "configure", { graph }, "user"));
    await archiveWorkflowRun(read().projectId, authored.run.runVersion);
    await start();
    const fresh = await readRun();
    const reconnected = await create();
    const switchOut = await reject(step("plan.plot", "configure", {
      graph: authoredShellGraph({ interior: false }),
    }, "user"));
    const outside = await reject(step("palette.roles", "rerun"));
    const engine = await reject(step("build.whole", "configure", { engine: "legacy_v1" }, "user"));
    const bypass = await reject(step("plan.plot", "configure", { breakpoint: false }, "user"));
    const strict = await reject(step("plan.plot", "configure", { operation: "mode", mode: "strict_replication" }, "user"));
    await step("plan.plot");
    const forged = { ...(await persisted()).artifacts["plan.plot"].macro, guides: [] };
    const custom = await reject(step("plan.plot", "approve", { macro: forged }, "user"));
    const approved = await step("plan.plot", "approve", { macro: { front: "-x" }, delivery: { kind: "structure" } }, "user");
    const missingJobs = await step("build.whole");
    const proposed = await fullStep("build.whole", "execute", { jobs: [{ partId: "base", code: 'voxel.block(0,0,0,"stone")' }] });
    const inspected = await fullStep("review.finish");
    const oldCatalog = scope.blockCatalog;
    scope.blockCatalog = { "local:trim": { states: {} } };
    const replaced = await reject(approve("review.finish"));
    scope.blockCatalog = oldCatalog;
    const finished = await approve("review.finish");
    await archiveWorkflowRun(read().projectId, finished.run.runVersion);
    const occupied = await reject(start());
    return { narrow, hole, switchTo, switchOut, outside, engine, bypass, strict, custom, replaced, occupied, missingJobs,
      floating: fresh.run.nodes["review.finish"].inspection.rules.floating_clusters,
      sameRun: reconnected.run.runId === fresh.run.runId, approved: approved.run.artifacts["plan.plot"],
      inputs: fresh.run.instances.find(instance => instance.id === "build.whole").inputs,
      catalogHash: proposed.run.artifacts["build.whole"].candidate.catalogHash, eligible: inspected.run.artifacts["review.finish"].report.verdict.eligible,
      status: finished.status, n2: finished.run.nodes["palette.roles"], n2Artifact: finished.run.artifacts["palette.roles"] };
  });
  for (const issue of [result.narrow, result.hole]) assert.match(issue, /范围冲突/);
  for (const issue of [result.switchTo, result.switchOut]) assert.match(issue, /active workflow/);
  assert.match(result.outside, /not a member|Unknown workflow instance/);
  assert.equal(result.floating, "error");
  assert.match(result.engine, /scoped_v2/);
  assert.match(result.bypass, /human approval/);
  assert.match(result.strict, /Archive.*strict replication/);
  assert.match(result.custom, /plot|guide/);
  assert.match(result.replaced, /catalog/i);
  assert.match(result.occupied, /空地块/);
  assert.equal(result.sameRun, true);
  assert.equal(result.approved.macro.front, "-x");
  assert.deepEqual(result.approved.delivery, { kind: "structure" });
  assert.match(result.missingJobs.error.message, /jobs|Supply the module input/);
  assert.equal(result.inputs.includes("ROLE_PALETTE"), false);
  assert.ok(result.catalogHash);
  assert.equal(result.eligible, true);
  assert.equal(result.status, "succeeded");
  assert.equal(result.n2, undefined);
  assert.equal(result.n2Artifact, undefined);
});

test("whole_build rejects an in-flight canvas change, an existing empty layout, and a strict project", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { createProject } = await import("/src/storage.ts");
    const start = () => create(plannedWholeGraph());
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    await seed({ width: 4, height: 4, length: 4 }, false, []);
    await start(); await step("plan.plot"); await approve("plan.plot");
    window.addEventListener("voxel-workflow-update", () => {
      scope.canvasMask = new Set(["0,0,0"]);
    }, { once: true });
    const conflict = await fullStep("build.whole", "execute", { jobs: [{ partId: "roof", code: 'voxel.block(3,3,3,"stone")' }] })
      .then(() => undefined, error => error.code);
    const { run } = await readRun();
    delete scope.canvasMask;
    await archiveWorkflowRun(read().projectId, run.runVersion);
    const hasLayout = await reject(start());
    const blocks = read().blocks.length;
    await createProject({ id: "strict-project", title: "Strict", size: read().size, updated: 1,
      workflowMode: "strict_replication", snapshot: new SceneHistory().exportSnapshot() });
    await reload("strict-project");
    return { conflict, attempt: run.nodes["build.whole"].status, candidate: run.artifacts["build.whole"],
      blocks, hasLayout, strict: await reject(start()) };
  });
  assert.equal(result.conflict, "project_conflict");
  assert.equal(result.attempt, "running");
  assert.equal(result.candidate, undefined);
  assert.equal(result.blocks, 0);
  assert.match(result.hasLayout, /既有布局/);
  assert.match(result.strict, /free mode/);
});

test("the review.shell gate follows the same two-storey house through obstruction and a scoped lintel repair", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ houseSize, houseDelivery, houseMacro, houseJobs, stairBeam, repairedLintel }) => {
    await seed(houseSize);
    await create(authoredShellGraph({ interior: false }));
    await step("plan.shell", "execute", { macro: houseMacro, delivery: houseDelivery });
    await approve("plan.shell");
    async function inspect(jobs) {
      const build = await fullStep("build.shell", "execute", { jobs });
      if (build.run.nodes["build.shell"].error) throw new Error(build.run.nodes["build.shell"].error);
      const inspected = await fullStep("review.shell");
      if (!inspected.run.artifacts["review.shell"]) throw new Error(inspected.run.nodes["review.shell"].error);
      const { ownership } = (await persisted()).artifacts["build.shell"].candidate;
      return { report: inspected.run.artifacts["review.shell"].report, fixedParts: ownership.filter(p => p.partId !== "lintel") };
    }
    const clear = await inspect(houseJobs);
    await step("build.shell", "rerun", { partIds: ["lintel"] });
    const blocked = await inspect([stairBeam]);
    const before = { run: await persisted(), scene: read() };
    const denied = await step("review.shell", "approve", { candidateId: blocked.report.candidateId }, "mcp");
    const after = { run: await persisted(), scene: read() };
    const repair = denied.run.availableCommands.find(({ action, nodeId }) => action === "rerun" && nodeId === "review.shell");
    if (!repair) throw new Error("The refused receipt did not offer review repair.");
    await invoke("workflow.step", { expectedProjectId: denied.guards.projectId, expectedRevision: denied.guards.revision,
      expectedContextRevision: denied.guards.contextRevision, runId: denied.run.runId, expectedRunVersion: denied.run.runVersion,
      nodeId: repair.nodeId, action: repair.action, input: { partIds: ["lintel"] }, opId: crypto.randomUUID() });
    const repaired = await inspect([repairedLintel]);
    const final = await step("review.shell", "approve", { candidateId: repaired.report.candidateId }, "user");
    return { clear, blocked, repaired, denied, before, after, final: final.status };
  }, { houseSize, houseDelivery, houseMacro, houseJobs, stairBeam, repairedLintel });
  for (const [stage, reached] of [[result.clear, 2], [result.blocked, 1], [result.repaired, 2]]) {
    const { assessment, verdict } = stage.report;
    assert.equal(assessment.reached, reached);
    assert.equal(assessment.total, 2);
    assert.deepEqual(assessment.targets.map(({ id, name, feet }) => ({ id, name, feet })), houseDelivery.targets);
    assert.deepEqual(assessment.targets.map(t => t.status), ["reached", reached === 2 ? "reached" : "blocked"]);
    assert.equal(verdict.eligible, reached === 2);
    assert.deepEqual(stage.fixedParts, result.clear.fixedParts);
  }
  assert.equal(result.clear.fixedParts.length, 3);
  assert.match(result.denied.error.message, /target_blocked/);
  assert.equal(result.denied.error.details.reason, "inspection_blocked");
  assert.equal(result.denied.error.recovery.next, "repair_then_reinspect");
  assert.deepEqual(result.before, result.after);
  assert.equal(result.final, "succeeded");
});

test("plan.shell freezes the declared walk across reload and rerun, and replanning invalidates candidate evidence", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 8, height: 5, length: 5 });
    await create(authoredShellGraph({ interior: false }), { humanApproval: true });
    await step("plan.shell", "configure", { breakpoint: false }, "user");
    const delivery = { kind: "walkable", entry: [1, 1, 2], targets: [{ id: "study", name: "书房", feet: [5, 1, 2] }] };
    const macro = { front: "+x", storeys: [], guides: [{ guideId: "house", kind: "mass", name: "House",
      boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 4, z: 4 } }] }] };
    const proposed = await fullStep("plan.shell", "execute", { macro, delivery });
    await approve("plan.shell");
    await reload();
    const frozen = (await persisted()).artifacts["plan.shell"].delivery;
    const build = await fullStep("build.shell", "execute", { partId: "floor", guideId: "house", code: 'voxel.box(0,0,0,7,0,4,"stone")' });
    if (build.run.nodes["build.shell"].error) throw new Error(build.run.nodes["build.shell"].error);
    const inspected = await fullStep("review.shell");
    if (!inspected.run.artifacts["review.shell"]) throw new Error(inspected.run.nodes["review.shell"].error);
    const checked = inspected.run.artifacts["review.shell"].report;
    await step("plan.shell", "rerun", {}, "user");
    const stale = (await persisted()).nodes["review.shell"].status;
    await step("plan.shell", "execute", { macro });
    const retained = (await persisted()).artifacts["plan.shell"].delivery;
    const revised = { ...delivery, targets: [{ id: "attic", name: "阁楼", feet: [5, 3, 2] }] };
    const noAgent = (await step("plan.shell", "approve", { delivery: revised })).error.message;
    await step("plan.shell", "approve", { delivery: revised }, "user");
    const saved = await persisted();
    return { waiting: proposed.run.nodes["plan.shell"].status, delivery, frozen, retained, revised, changed: saved.artifacts["plan.shell"].delivery,
      walk: checked.verdict.walkStatus, verified: checked.assessment.targets.map(t => t.id), stale, noAgent,
      inMacro: Object.hasOwn(scene().macro, "delivery"), cursor: saved.currentInstance };
  });
  assert.equal(result.waiting, "awaiting_review");
  assert.deepEqual(result.frozen, result.delivery);
  assert.deepEqual(result.retained, result.delivery);
  assert.equal(result.walk, "passed");
  assert.deepEqual(result.verified, ["study"]);
  assert.equal(result.stale, "stale");
  assert.match(result.noAgent, /Studio user/);
  assert.deepEqual(result.changed, result.revised);
  assert.equal(result.inMacro, false);
  assert.equal(result.cursor, "build.shell");
});

test("strict command authorization and graph proposals preserve the project mode and G0 gate", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    await seed(undefined, false, [], [], undefined, "strict_replication");
    await create({ template: "photo_replica" }, { humanApproval: true });
    const initial = await readRun();
    const inferredPolicy = initial.run.preset;
    const withoutEvidence = structuredClone(initial.run.graph);
    withoutEvidence.edges = withoutEvidence.edges.filter(edge => edge.type !== "REFERENCE_PACK");
    const missingEvidence = await reject(step("plan.brief", "configure", { graph: withoutEvidence }, "user"));
    const wrongCommand = await reject(step("palette.roles", "configure", { operation: "camera" }, "user"));
    const wrongAction = await reject(step("ref.photo", "execute", { operation: "G0" }, "user"));
    const wrongCaller = await reject(step("ref.photo", "approve", { operation: "G0" }));
    const modeRequest = await args("ref.photo", "configure", { operation: "mode", mode: "free" });
    const modeAsAgent = await reject(invoke("workflow.step", modeRequest));
    const staleModeRequest = await reject(invoke("workflow.step", { ...modeRequest, expectedContextRevision: 5 }, "user"));
    const afterRejected = await readRun();
    const switched = await invoke("workflow.step", modeRequest, "user");
    const replayed = await invoke("workflow.step", modeRequest, "user");
    const changedRaw = await reject(invoke("workflow.step", { ...modeRequest, nodeId: "plan.brief" }, "user"));
    const nextWithoutMode = await reject(step("ref.photo", "execute", { operation: "nextGate" }));
    return { inferredPolicy, missingEvidence, initial: initial.run.runVersion, wrongCommand, wrongAction,
      wrongCaller, modeAsAgent, staleModeRequest, afterRejected: afterRejected.run.runVersion,
      switched, replayed, changedRaw, nextWithoutMode };
  });
  assert.equal(result.inferredPolicy, "replication");
  assert.match(result.missingEvidence, /requires evidence connections/);
  assert.match(result.wrongCommand, /Unknown workflow operation/);
  assert.match(result.wrongAction, /Unknown workflow operation/);
  assert.match(result.wrongCaller, /trusted human/);
  assert.match(result.modeAsAgent, /Only the Studio user/);
  assert.match(result.staleModeRequest, /changed/);
  assert.equal(result.afterRejected, result.initial);
  assert.equal(result.switched.mode, "free");
  assert.deepEqual(result.replayed, result.switched);
  assert.match(result.changedRaw, /different arguments/);
  assert.match(result.nextWithoutMode, /changed/);
});

test("strict continuation rechecks the saved G2 hashes and matching live shell", async t => {
  const { page } = await sandbox(t);
  const { graph } = await acceptedShell(page);
  const result = await page.evaluate(async graph => {
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const db = await openProjectDatabase();
    const original = await libraryStorage().get("workflowRuns", read().projectId);
    function save(row) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction("workflowRuns", "readwrite");
        tx.objectStore("workflowRuns").put(row);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
    const configure = () => step("review.g2", "configure", { graph }, "user");
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const tampered = structuredClone(original);
    tampered.run.replication.evidence.receipt.hashes.packHash = "f".repeat(64);
    tampered.run.checkReceipts.find(entry => entry.nodeId === "build.shell").receipt.hashes.packHash = "f".repeat(64);
    await save(tampered);
    const staleReceipt = await reject(configure());
    await save({ ...original, shellMarker: "unrelated-shell" });
    const wrongMarker = await reject(configure());
    await save(original);
    const attached = await configure();
    const exteriorRollback = await reject(step("review.g2", "rollback", {}, "user"));
    return { staleReceipt, wrongMarker, exteriorRollback, attached, originalVersion: original.run.runVersion,
      shellMarker: scene().shellLock.baseMarker, originalMarker: original.shellMarker };
  }, graph);
  assert.match(result.staleReceipt, /current shell committed by G2/);
  assert.match(result.wrongMarker, /current G2 receipt/);
  assert.match(result.exteriorRollback, /detach.*interior|disconnect.*interior/i);
  assert.equal(result.attached.run.runVersion, result.originalVersion + 1);
  assert.equal(result.attached.run.currentInstance, "plan.rooms");
  assert.ok(result.attached.run.graph.edges.some(edge => edge.from === "palette.roles" && edge.to === "build.interior" && edge.type === "ROLE_PALETTE"));
  assert.equal(result.shellMarker, result.originalMarker);
});

test("free review.shell routes approved guide IDs only along the attached feedback edge", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    await seed();
    const graph = structuredClone(authoredShellGraph({ roles: true }));
    await create(graph, { humanApproval: true });
    await bindHousePalette();
    const changePreset = await reject(step("plan.brief", "configure", { graph: createTemplateGraph("photo_replica", { strict: true }) }, "user"));
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    const guideId = scene().macro.guides[0].guideId;
    const feedback = "Adjust the selected guide and inspect the updated shell.";
    const detached = await reject(step("review.shell", "rerun", { guideIds: [guideId], feedback }));
    graph.edges.push({ from: "review.shell", to: "plan.shell", type: "INSPECTION_REPORT" });
    await step("review.shell", "configure", { graph }, "user");
    const unknown = await reject(step("review.shell", "rerun", { guideIds: ["absent-guide"] }));
    const mixed = await reject(step("review.shell", "rerun", { guideIds: [guideId], partIds: [guideId] }));
    const request = { ...await args("review.shell", "rerun", { guideIds: [guideId], feedback }), compact: false };
    const routed = await invoke("workflow.step", request);
    const replayed = await invoke("workflow.step", request);
    const stored = await persisted();
    return { detached, changePreset, unknown, mixed, routed, replayed, guideId, feedback,
      rerunGuides: stored.nodes["plan.shell"].staleGuideIds, shellLock: scene().shellLock };
  });
  assert.match(result.changePreset, /Archive the active workflow before changing its mode/);
  assert.match(result.detached, /重新连接审查与布局/);
  assert.match(result.unknown, /guide/i);
  assert.match(result.mixed, /guideIds/);
  assert.equal(result.routed.run.currentInstance, "plan.shell");
  assert.equal(result.routed.run.feedback["plan.shell"], result.feedback);
  assert.deepEqual(result.rerunGuides, [result.guideId]);
  assert.deepEqual(result.replayed, result.routed);
  assert.equal(result.shellLock, undefined);
});

test("the provider can use the advertised construction rerun while review.shell is reviewing its candidate", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    const discovery = await invoke("workflow.get", {}, "provider");
    const partId = discovery.run.artifacts["build.shell"].candidate.affectedPartIds[0];
    const { expectedProjectId, expectedRevision, expectedContextRevision, ...request } = await args("build.shell", "rerun", { partIds: [partId] });
    const repair = { domain: "workflow", action: "step", args: { ...request, compact: true,
      guards: { projectId: expectedProjectId, revision: expectedRevision, contextRevision: expectedContextRevision } } };
    const { runWorkflowWithProvider } = await import("/src/agentWorkflowProvider.ts");
    const nodes = [];
    const fetchNetwork = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/chat/completions")) return fetchNetwork(url, options);
      const { messages } = JSON.parse(options.body);
      const prompt = JSON.parse(messages.find(message => message.role === "user").content);
      const review = prompt.nodeId === "review.shell";
      const message = review ? { content: null, tool_calls: [{ id: "repair-call", type: "function",
        function: { name: "domain_call", arguments: JSON.stringify(repair) } }] } : { content: "Construction repair is ready." };
      return Response.json({ choices: [{ message, finish_reason: review ? "tool_calls" : "stop" }] });
    };
    try {
      const outcome = await runWorkflowWithProvider({ kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" },
        "Repair the reviewed construction", { call: invoke, context: read, allowImages: true, onNode: nodeId => nodes.push(nodeId),
          read: () => { throw new Error("Unexpected provider read"); } }, new AbortController().signal);
      const saved = await persisted();
      return { commands: discovery.run.availableCommands, outcome, nodes, stalePartIds: saved.nodes["build.shell"].stalePartIds, partId };
    } finally {
      window.fetch = fetchNetwork;
    }
  });
  assert.ok(result.commands.some(({ nodeId, action, operation }) => nodeId === "build.shell" && action === "rerun" && operation === undefined));
  assert.deepEqual(result.nodes, ["review.shell", "build.shell"]);
  assert.match(result.outcome.message, /repair is ready/);
  assert.deepEqual(result.stalePartIds, [result.partId]);
});

test("a human can approve remeasured free layout bounds in the same scene transaction", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const point = (x, y, z) => ({ x, y, z });
    const macro = maxX => ({ front: "+z", storeys: [], guides: [{ guideId: "extension", kind: "mass", name: "Extension",
      boxes: [{ min: point(2, 0, 2), max: point(maxX, 3, 4) }] }] });
    await seed({ width: 8, height: 8, length: 8 });
    await create(authoredShellGraph({ interior: false }), { humanApproval: true });
    const draft = await fullStep("plan.shell", "execute", { macro: macro(9) });
    const before = read();
    const agent = await reject(step("plan.shell", "approve", { macro: macro(11), confirmExpansion: true }));
    const unconfirmed = await reject(step("plan.shell", "approve", { macro: macro(11), confirmExpansion: false }, "user"));
    const request = await args("plan.shell", "approve", { macro: macro(11), confirmExpansion: true });
    const approved = await invoke("workflow.step", request, "user");
    const replayed = await invoke("workflow.step", request, "user");
    const after = read();
    return { agent, unconfirmed, draft: draft.run.nodes["plan.shell"].status, approved, replayed, startSize: before.size, endSize: after.size,
      revisionDelta: after.revision - before.revision, historyDelta: after.timeline.position - before.timeline.position,
      extent: scene().macro.guides[0].boxes[0].max.x };
  });
  assert.match(result.agent, /Only the Studio user/);
  assert.match(result.unconfirmed, /confirm|required expansion/i);
  assert.equal(result.draft, "awaiting_review");
  assert.equal(result.approved.run.nodes["plan.shell"].status, "succeeded");
  assert.deepEqual(result.replayed, result.approved);
  assert.deepEqual(result.startSize, { width: 8, height: 8, length: 8 });
  assert.deepEqual(result.endSize, { width: 12, height: 8, length: 8 });
  assert.equal(result.revisionDelta, 1);
  assert.equal(result.historyDelta, 1);
  assert.equal(result.extent, 11);
});

test("removing a detached advisory reference clears ref.style and retains the attachment", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const graph = structuredClone(authoredShellGraph({ interior: false, roles: true, style: true }));
    await seed();
    await create(graph);
    const { action, nodeId, ...attach } = await args("ref.style");
    const canvas = Object.assign(document.createElement("canvas"), { width: 32, height: 32 });
    const { asset } = await invoke("workflow.attach_reference", { ...attach,
      image: { base64: canvas.toDataURL().split(",")[1], facing: "front" } });
    const { refId, sha256, width, height } = asset;
    await step("ref.style", "configure", { operation: "reference", pack: {
      mode: "style", references: [{ refId, sha256, width, height, facing: "-z", source: "Advisory photograph" }],
    } });
    const removal = { operation: "reference", pack: { mode: "none" } };
    const blocked = await step("ref.style", "configure", removal).then(reply => reply.error?.message ?? "", error => error.message);
    graph.edges = graph.edges.filter(edge => edge.from !== "ref.style");
    await step("plan.brief", "configure", { graph }, "user");
    await step("ref.style", "configure", removal);
    const withoutRef = { instances: graph.instances.filter(node => node.id !== "ref.style"), edges: graph.edges };
    const request = await args("plan.brief", "configure", { graph: withoutRef });
    const removed = await invoke("workflow.step", request, "user");
    const replayed = await invoke("workflow.step", request, "user");
    const stored = await persisted();
    const review = await invoke("workflow.get", { review: { scopeId: "root" } });
    return { blocked, removed, replayed, referenceNode: stored.nodes["ref.style"], artifact: stored.artifacts["ref.style"],
      attachment: review.assets[0]?.refId, refId };
  });
  assert.match(result.blocked, /disconnect the style reference edges/);
  assert.deepEqual(result.replayed, result.removed);
  assert.equal(result.referenceNode, undefined);
  assert.equal(result.artifact, undefined);
  assert.equal(result.attachment, result.refId);
});

test("cancellation settles its own attempt and a replaced run wins over a pending refusal", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    await seed(undefined, false, []);
    const original = await create({ template: "whole_build" });
    const { projectId, revision } = read();
    const request = await args("build.whole", "execute", { jobs: [{ partId: "wall", code: 'voxel.block(0,0,0,"stone")' }] });
    const cancel = new AbortController();
    window.addEventListener("voxel-workflow-update", () => cancel.abort(), { once: true });
    const capture = promise => promise.then(result => ({ result }), error => ({ code: error.code, name: error.name }));
    const aborted = await capture(invoke("workflow.step", request, "mcp", cancel.signal));
    const failed = await invoke("workflow.step", request);
    const rerun = await args("build.whole", "rerun");
    const results = await Promise.all([rerun, { ...rerun, opId: crypto.randomUUID() }].map(args => capture(invoke("workflow.step", args))));
    const invalid = await args("build.whole", "execute", { operation: "unknown" });
    const db = libraryStorage(), readState = db.workflowProjectState;
    let archived = false;
    db.workflowProjectState = async (id, receiptId) => {
      if (receiptId === undefined && !archived) {
        archived = true;
        await archiveWorkflowRun(id, invalid.expectedRunVersion);
      }
      return readState.call(db, id, receiptId);
    };
    const raced = await capture(invoke("workflow.step", invalid));
    db.workflowProjectState = readState;
    const replaced = await create({ template: "whole_build" });
    const old = await capture(invoke("workflow.step", invalid));
    return { original, aborted, failed, results, raced, old, replaced, revision, scope: read() };
  });
  assert.equal(result.aborted.name, "AbortError");
  assert.equal(result.failed.status, "failed");
  assert.equal(result.failed.run.runVersion, result.original.run.runVersion + 2);
  assert.equal(result.failed.error, undefined);
  assert.equal(result.failed.inputError, undefined);
  assert.equal(result.results.filter(result => result.result).length, 1);
  assert.equal(result.results.filter(result => result.code === "project_conflict").length, 1);
  assert.equal(result.raced.code, "project_conflict");
  assert.equal(result.old.code, "project_conflict");
  assert.notEqual(result.replaced.run.runId, result.original.run.runId);
  assert.equal(result.scope.revision, result.revision);
  assert.deepEqual(result.scope.blocks, []);
});
