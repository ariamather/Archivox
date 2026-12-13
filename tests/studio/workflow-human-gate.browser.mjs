import assert from "node:assert/strict";
import { test } from "node:test";
import { openPage, sandbox } from "./workflow-service-harness.mjs";
import { viteFsUrl } from "../support/test-host.mjs";

const callers = ["user", "mcp", "provider"];
const templates = viteFsUrl(new URL("../../packages/core/src/workflowTemplates.ts", import.meta.url));

test("creation validates, freezes and cold-reads the approval policy for each run", async t => {
  const { context, page } = await sandbox(t);
  const created = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const graph = { template: "whole_build" };
    const reject = promise => promise.then(result => result.error?.message ?? "", error => error.message);
    const invalid = [];
    for (const humanApproval of [null, "false", 0, undefined]) invalid.push(await reject(create(graph, { humanApproval })));
    invalid.push(await reject(create({ ...graph, humanApproval: true })));
    const run = (await create(graph)).run;
    const spoofed = [];
    for (const key of ["humanApproval", "caller", "approvedBy"]) {
      spoofed.push(await reject(invoke("workflow.step", { ...await args("plan.plot"), [key]: true })));
      spoofed.push(await reject(step("plan.plot", "execute", { [key]: true })));
    }
    return { invalid, spoofed, runId: run.runId, policy: run.humanApproval, breakpoint: run.nodes["plan.plot"].breakpoint };
  });
  for (const error of created.invalid) assert.match(error, /humanApproval/);
  for (const error of created.spoofed) assert.match(error, /humanApproval|caller|approvedBy/);
  assert.equal(created.policy, false);
  assert.equal(created.breakpoint, false);
  const cold = await openPage(context);
  const read = await cold.evaluate(async () => {
    await reload();
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const old = await persisted();
    const reused = (await create()).run;
    const conflict = await create(undefined, { humanApproval: true }).then(() => "", error => error.message);
    const archived = await archiveWorkflowRun(old.projectId, old.runVersion);
    const next = (await create(undefined, { humanApproval: true })).run;
    return { reused, conflict, archived, next };
  });
  assert.equal(read.reused.runId, created.runId);
  assert.equal(read.reused.humanApproval, false);
  assert.match(read.conflict, /different humanApproval policy/);
  assert.equal(read.archived.humanApproval, false);
  assert.equal(read.next.humanApproval, true);
  assert.notEqual(read.next.runId, created.runId);
  assert.equal(read.next.runVersion, read.archived.runVersion + 1);
});

test("a concurrent create loser checks the winning run policy before reuse", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { executeWorkflowTool } = await import("/src/workflowService.ts");
    await seed(undefined, false, []);
    const db = libraryStorage(), commit = db.commitProject;
    async function race(loserOptions, template = "whole_build") {
      const graph = { template };
      let winner;
      db.commitProject = async encoded => {
        db.commitProject = commit;
        // The winner publishes its own head. The losing caller keeps its original guards.
        winner = (await executeWorkflowTool({ ...host, refresh: async () => {} }, "workflow.create",
          { ...versionGuards(), graph, humanApproval: true }, "mcp")).run;
        return commit.call(db, encoded);
      };
      try {
        const loser = await create(graph, loserOptions).then(({ run }) => run.runId, error => error.message);
        await reload();
        await archiveWorkflowRun(winner.projectId, winner.runVersion);
        return { winner: winner.runId, loser };
      } finally { db.commitProject = commit; }
    }
    return { mismatch: await race({ humanApproval: false }), omitted: await race(), explicit: await race({ humanApproval: true }),
      strictMismatch: await race({ humanApproval: false }, "photo_replica") };
  });
  assert.match(result.mismatch.loser, /different humanApproval policy/);
  assert.match(result.strictMismatch.loser, /different humanApproval policy/);
  assert.equal(result.omitted.loser, result.omitted.winner);
  assert.equal(result.explicit.loser, result.explicit.winner);
});

test("cold reads resolve missing schema 2 policy and reject corrupt policy values", async t => {
  const { context, page } = await sandbox(t);
  await page.evaluate(async () => {
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    await seed(undefined, false, []);
    await create(undefined, { humanApproval: true });
    window.setRawPolicy = async value => {
      const db = await openProjectDatabase();
      await new Promise((resolve, reject) => {
        const tx = db.transaction("workflowRuns", "readwrite"), table = tx.objectStore("workflowRuns");
        const request = table.get(read().projectId);
        request.onsuccess = () => {
          const row = request.result;
          if (value === undefined) delete row.run.humanApproval;
          else row.run.humanApproval = value;
          table.put(row);
        };
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    };
    await setRawPolicy();
  });
  const cold = await openPage(context);
  await cold.evaluate(() => reload());
  assert.equal(await cold.evaluate(async () => (await persisted()).humanApproval), true);
  assert.equal(await cold.evaluate(async () => (await create()).run.humanApproval), true);
  assert.equal(await cold.evaluate(async () => (await create(undefined, { humanApproval: true })).run.humanApproval), true);
  await assert.rejects(cold.evaluate(() => create(undefined, { humanApproval: false })), /different humanApproval policy/);
  await page.evaluate(() => setRawPolicy(null));
  await assert.rejects(cold.evaluate(() => readRun()), /Corrupt workflow run/);
});

test("automatic graph edits keep new and reconfigured layout breakpoints off", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const graph = authoredShellGraph({ interior: false });
    await create(graph);
    const changed = structuredClone(authoredShellGraph());
    delete changed.instances.find(node => node.id === "plan.shell").config.gate;
    await step("plan.shell", "configure", { graph: changed }, "user");
    const denied = await step("plan.shell", "configure", { breakpoint: true }, "user").then(() => "", error => error.message);
    return { run: await persisted(), denied };
  });
  assert.equal(result.run.nodes["plan.shell"].breakpoint, false);
  assert.equal(result.run.nodes["plan.rooms"].breakpoint, false);
  assert.match(result.denied, /Human breakpoints require/);
});

test("automatic checked plot publishes its approval contract after execute", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async callers => {
    await seed(undefined, false, []);
    const opened = await create({ template: "whole_build" });
    const ready = await readRun();
    const draft = await step("plan.plot", "execute", {}, "mcp");
    const reads = await Promise.all(callers.map(caller => invoke("workflow.get", { projectionNodeId: "plan.plot" }, caller)));
    const pending = await args("plan.plot", "approve", {});
    const unauthenticated = await invoke("workflow.step", pending, false).then(() => "", error => error.message);
    const { readWorkflowExecutionState } = await import("/src/workflowExecutionStorage.ts");
    const { reduceWorkflowRun } = await import("/src/workflowRunState.ts");
    const { run } = await readWorkflowExecutionState(read().projectId);
    const attempt = { nodeId: "plan.plot", opId: crypto.randomUUID(), expectedRunVersion: run.run.runVersion, action: "approve" };
    const settings = { projectGeneration: read().revision, projectSize: read().size, sceneMarker: "forged-write",
      layoutApproval: { size: read().size, confirmExpansion: true } };
    const forged = await Promise.all([
      reduceWorkflowRun(run, attempt, settings),
      reduceWorkflowRun(run, attempt, { ...settings, caller: "user" }),
      reduceWorkflowRun(run, attempt, { ...settings, caller: "mcp",
        automaticApproval: { actor: { kind: "system", actorId: "workflow-auto" }, caller: "user", basis: "layout" } }),
    ].map(result => result.then(() => "", error => error.message)));
    const committed = await invoke("workflow.step", pending, "mcp");
    return { opened, ready, draft, reads, unauthenticated, forged, committed };
  }, callers);
  assert.equal(result.opened.run.nodes["plan.plot"].breakpoint, false);
  assert.equal(result.ready.run.nodeContract.approve, undefined);
  assert.equal(result.draft.status, "awaiting_review");
  assert.match(result.unauthenticated, /Unknown workflow caller/);
  for (const error of result.forged) assert.match(error, /requires the service decision/);
  assert.equal(result.committed.run.nodes["plan.plot"].status, "succeeded");
  for (const { status, run } of result.reads) {
    assert.equal(status, "awaiting_review");
    assert.deepEqual(run.nodeContract.approve, { required: [], requiresHuman: false, exampleInput: {} });
    assert.deepEqual(run.projectionContract, run.nodeContract);
    assert.ok(run.availableCommands.some(command => command.nodeId === "plan.plot" && command.action === "approve"));
  }
});

async function assertGate(page, nodeId, { operation, pending = false, human = !!operation } = {}) {
  const rows = await page.evaluate(async ({ callers, nodeId }) => Promise.all(callers.map(async caller => {
    const { run } = await invoke("workflow.get", {}, caller);
    return { current: run.currentInstance, status: run.nodes[nodeId].status, approve: run.nodeContract?.approve,
      commands: run.availableCommands.filter(command => command.nodeId === nodeId && command.action === "approve") };
  })), { callers, nodeId });
  for (const [index, row] of rows.entries()) {
    assert.equal(row.current, nodeId);
    assert.equal(row.status, pending ? "awaiting_review" : "ready");
    assert.equal(row.approve?.requiresHuman ?? false, human);
    if (operation && operation !== "approve") assert.ok(row.approve.required.includes("operation=" + operation));
    assert.deepEqual(row.commands, pending && (!human || callers[index] === "user") ? [
      { nodeId, action: "approve", ...(operation && operation !== "approve" && { operation }) },
    ] : []);
  }
}

async function assertHumanApproval(page, nodeId, input) {
  const { denied, unchanged, approved, replayed } = await page.evaluate(async ({ nodeId, input }) => {
    const before = await persisted();
    const request = await args(nodeId, "approve", input);
    const denied = await Promise.all(["mcp", "provider"].map(caller =>
      invoke("workflow.step", { ...request, opId: crypto.randomUUID() }, caller)
        .then(result => result.error?.message, error => error.message)));
    const after = await persisted();
    const approved = await invoke("workflow.step", request, "user");
    await reload();
    const replayed = await invoke("workflow.step", request, "user");
    return { denied, unchanged: JSON.stringify(before) === JSON.stringify(after), approved, replayed };
  }, { nodeId, input });
  assert.ok(unchanged);
  for (const error of denied) assert.match(error, /Only the Studio user|trusted human decision/);
  assert.equal(approved.run.nodes[nodeId].status, "succeeded");
  assert.deepEqual(replayed, approved);
  return approved;
}

const freeLayouts = [
  { label: "plot with omitted gate", guides: "plot", humanBefore: true, error: /human approval/ },
  { label: "plot with a declared gate", guides: "plot", gate: "human", humanBefore: true },
  { label: "authored human breakpoint switched off", gate: "human", breakpoint: false, humanBefore: true, auto: true },
  { label: "authored automatic breakpoint switched on", breakpoint: true },
  { label: "expansion with the breakpoint off", expansion: true },
  { label: "delivery with the breakpoint off", delivery: { kind: "structure" } },
];

for (const scenario of freeLayouts) {
  test("effective gate for " + scenario.label, async t => {
    const { context, page } = await sandbox(t);
    const id = "plan.plot";
    await page.evaluate(async ({ templates, id, guides, gate, expansion }) => {
      const { createTemplateGraph } = await import(templates);
      const { instances, edges } = createTemplateGraph("whole_build");
      const graph = { edges, instances: instances.map(instance => instance.id === id
        ? { ...instance, config: { scope: "exterior", guides: guides ?? "authored", ...(gate && { gate }) } } : instance) };
      await seed({ width: 8, height: 8, length: 8 }, !!expansion, []);
      await create(graph, { humanApproval: true });
    }, { templates, id, ...scenario, error: undefined });
    await assertGate(page, id, { human: !!scenario.humanBefore });
    if (scenario.error) {
      const error = await page.evaluate(id => step(id, "configure", { breakpoint: false }, "user")
        .then(result => result.error?.message, error => error.message), id);
      assert.match(error, scenario.error);
    }
    if (scenario.breakpoint !== undefined) {
      await page.evaluate(({ id, breakpoint }) => step(id, "configure", { breakpoint }, "user"), { id, breakpoint: scenario.breakpoint });
      await assertGate(page, id, { human: scenario.breakpoint });
    }
    const cold = await openPage(context);
    await cold.evaluate(() => reload());
    await assertGate(cold, id, { human: !!(scenario.breakpoint ?? scenario.humanBefore) });
    const execution = await cold.evaluate(async ({ id, guides, expansion, delivery }) => {
      const macro = { front: "+z", storeys: [], guides: [{ guideId: "hall", name: "Hall", kind: "mass",
        boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: expansion ? 9 : 4, y: 3, z: 4 } }] }] };
      return step(id, "execute", guides === "plot" ? {} : { macro, ...(delivery && { delivery }) }, "provider");
    }, { id, guides: scenario.guides, expansion: scenario.expansion, delivery: scenario.delivery });
    assert.equal(execution.run.nodes[id].status, scenario.auto ? "succeeded" : "awaiting_review",
      execution.error?.message ?? execution.run.nodes[id].error);
    await page.evaluate(() => reload());
    if (scenario.auto) {
      const denied = await page.evaluate(id => step(id, "approve", {}, "user").then(result => result.error?.message, error => error.message), id);
      assert.match(denied, /Unknown workflow operation/);
      assert.equal((await page.evaluate(() => persisted())).currentInstance, "build.whole");
      return;
    }
    await assertGate(page, id, { operation: "approve", pending: true });
    const input = scenario.expansion ? { confirmExpansion: true } : {};
    if (scenario.expansion) {
      const declined = await page.evaluate(id => step(id, "approve", { confirmExpansion: false }, "user")
        .then(result => result.error?.message, error => error.message), id);
      assert.match(declined, /Confirm the required expansion/);
    }
    const result = await assertHumanApproval(page, id, input);
    if (scenario.expansion) assert.deepEqual(result.run.artifacts[id].requiredBounds, { width: 10, height: 8, length: 8 });
    if (scenario.delivery) assert.deepEqual(result.run.artifacts[id].delivery, scenario.delivery);
  });
}

test("effective strict G0, G1 and G2 gates agree across callers and cold reads", async t => {
  const { context, page } = await sandbox(t);
  await page.evaluate(async () => {
    await seed({ width: 8, height: 8, length: 8 });
    await create({ template: "photo_replica" }, { humanApproval: true });
  });
  await assertGate(page, "ref.photo", { operation: "G0" });
  const { camera, macro, expected, refBox } = await page.evaluate(async () => {
    const { nodeId, action, ...attach } = await args("ref.photo");
    const image = document.createElement("canvas");
    image.width = 128;
    image.height = 96;
    image.getContext("2d").fillRect(0, 0, 128, 96);
    const { asset } = await invoke("workflow.attach_reference", {
      ...attach, image: { base64: image.toDataURL().split(",")[1], facing: "front" },
    });
    const { refId, sha256, width, height } = asset;
    const point = (x, y, z) => ({ x, y, z });
    const refBox = { x: 0.2, y: 0.15, width: 0.65, height: 0.65 };
    const expected = { kind: "ratio", value: 2, tolerance: 0.1 };
    await step("ref.photo", "configure", { operation: "reference", budgets: [], pack: {
      mode: "strict", references: [{ refId, sha256, width, height, source: "Front photograph", facing: "+z" }],
      datum: { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 }, overrides: [],
      checklist: [{ checkId: "tower-ratio", label: "Tower height", priority: "P0", layer: "layout", refId, refBox,
        expected, guideIds: ["tower"], geometry: { kind: "towerRatio", tower: "tower" } }],
    } });
    return {
      camera: { refId, eye: point(4, 5, 18), target: point(4, 4, 3), fov: 50, anchors: [], referenceBaseline: 0.7 },
      macro: { front: "+z", storeys: [], guides: [{ guideId: "tower", kind: "mass", name: "Tower",
        boxes: [{ min: point(2, 0, 2), max: point(5, 7, 5) }] }] },
      expected, refBox,
    };
  });
  const cold = await openPage(context);
  await cold.evaluate(() => reload());
  await assertGate(cold, "ref.photo", { operation: "G0", pending: true });
  await assertHumanApproval(cold, "ref.photo", { operation: "G0" });
  await cold.evaluate(async () => {
    await step("plan.brief", "execute", { useExample: true });
    await step("palette.roles", "execute", { useExample: true });
  });
  await assertGate(cold, "plan.macro", { operation: "G1" });
  await cold.evaluate(macro => step("plan.macro", "execute", { macro }), macro);
  await page.evaluate(() => reload());
  await assertGate(page, "plan.macro", { operation: "G1", pending: true });
  await assertHumanApproval(page, "plan.macro", { operation: "G1", camera, budgets: [], confirmExpansion: false });
  await page.evaluate(() => step("build.shell", "execute", {
    jobs: [{ partId: "tower-stone", guideId: "tower", code: 'voxel.box(2,0,2,5,7,5,"stone")' }],
  }));
  await assertGate(page, "review.g2", { operation: "G2" });
  await page.evaluate(() => step("review.g2", "execute"));
  await cold.evaluate(() => reload());
  await assertGate(cold, "review.g2", { operation: "G2", pending: true });
  const { hashes } = await cold.evaluate(() => invoke("workflow.get", { review: { scopeId: "root" } }));
  const receipt = { version: 1, scopeId: "root", hashes, items: [{ checkId: "tower-ratio",
    expected, observed: { kind: "ratio", value: 2 }, refBox, candBox: refBox, verdict: "pass", route: { kind: "none" } }] };
  const approved = await assertHumanApproval(cold, "review.g2", { operation: "G2", receipt });
  assert.equal(approved.status, "succeeded");
});
