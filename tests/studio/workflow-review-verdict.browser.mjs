import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { attachPhoto } from "./workflow-replica-fixture.mjs";
import { sandbox } from "./workflow-service-harness.mjs";
import { review, build, plot, floating, grounded, hardReviewGraph, offered, approval, noApproval } from "./workflow-review-verdict-helpers.mjs";

const candidateSceneTools = [/\bscene_inspect\b/, /\bscene_render\b/];

function assertCandidateSceneTools(hint) {
  assert.match(hint, /run\.candidateId/);
  for (const tool of candidateSceneTools) assert.match(hint, tool);
}

function assertNoCandidateSceneTools(hint) {
  for (const tool of candidateSceneTools) assert.doesNotMatch(hint, tool);
}

async function assertStructuralReviewGuidance(t) {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ plot, build, review, grounded }) => {
    await seed(undefined, false, []);
    await create({ template: "whole_build" }, { humanApproval: false });
    await step(build, "execute", grounded);
    await step(review, "execute", {}, "provider");
    const contracts = [];
    for (const caller of ["mcp", "provider", "user"]) {
      const full = await invoke("workflow.get", {}, caller);
      const compact = await invoke("workflow.get", { compact: true }, caller);
      contracts.push({ caller, full: full.run.nodeContract, compact: compact.run.nodeContract,
        status: full.run.nodes[review].status, candidateId: full.protocol.candidate.candidateId });
    }
    const provider = contracts.find(entry => entry.caller === "provider");
    const accepted = await step(review, "approve", provider.full.approve.exampleInput, "provider");
    return { contracts, accepted: accepted.protocol.review.accepted, blocks: read().blocks.length, renders: calls.renders.length };
  }, { plot, build, review, grounded });
  for (const { caller, full, compact, status, candidateId } of result.contracts) {
    assert.equal(status, "awaiting_review");
    assert.deepEqual(compact, full);
    assert.match(full.hint, /\bstructural acceptance\b/i);
    assert.match(full.hint, /workflow\.view.*candidateId.*viewId/);
    assert.deepEqual(full.approve.exampleInput, { candidateId });
    if (caller === "mcp") assertCandidateSceneTools(full.hint);
    else assertNoCandidateSceneTools(full.hint);
  }
  assert.equal(result.accepted, true);
  assert.equal(result.blocks, 1);
  assert.equal(result.renders, 0);
}

async function assertG2Guidance(t) {
  const { page } = await sandbox(t);
  await page.evaluate(async () => {
    await seed(undefined, false, [], [], undefined, "strict_replication");
    await create({ template: "photo_replica" }, { humanApproval: true });
  });
  const pack = await attachPhoto(page, "strict");
  const result = await page.evaluate(async pack => {
    const { refId } = pack.references[0];
    pack.datum = { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 };
    pack.checklist = [{ checkId: "facade-ratio", label: "Facade height and width", priority: "P0", layer: "layout",
      refId, refBox: { x: 0.15, y: 0.15, width: 0.7, height: 0.7 },
      expected: { kind: "ratio", value: 7 / 13, tolerance: 0.01 }, guideIds: ["shell"],
      geometry: { kind: "towerRatio", tower: "shell" } }];
    const camera = { refId, eye: { x: 15, y: 7, z: 33 }, target: { x: 15, y: 4, z: 15 },
      fov: 50, anchors: [], referenceBaseline: 0.7 };
    await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    await step("ref.photo", "approve", { operation: "G0" }, "user");
    await bindHousePalette();
    await step("plan.macro", "execute", { macro: starterMacro(read().size) });
    await step("plan.macro", "approve", { operation: "G1", camera, budgets: [], confirmExpansion: false }, "user");
    await buildHouse("build.shell");
    await step("review.g2");
    const full = await readRun();
    const compact = await invoke("workflow.get", { compact: true });
    return { status: full.run.nodes["review.g2"].status, full: full.run.nodeContract, compact: compact.run.nodeContract };
  }, pack);
  assert.equal(result.status, "awaiting_review");
  assert.deepEqual(result.compact, result.full);
  assert.deepEqual(result.full.approve.required.filter(field => /operation|hashes/.test(field)), ["operation=G2", "receipt.hashes"]);
  assert.equal(result.full.approve.requiresHuman, true);
  assert.match(result.full.hint, /workflow\.view.*Check-2.*(?:pairs|crops)/);
  assert.match(result.full.hint, /operation=evidence.*hashes.*independent critic/i);
  assert.match(result.full.rerun.source, /repair route.*stalePartIds/);
  assertNoCandidateSceneTools(result.full.hint);
}

async function storedWorkflowState(page) {
  return page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const stores = ["projects", "projectBases", "projectEdits", "workflowRuns", "workflowReceipts", "projectCommitReceipts"];
      const tx = db.transaction(stores, "readonly");
      const rows = await Promise.all(stores.map(name => read(tx.objectStore(name).getAll())));
      return JSON.stringify(rows, (_, value) => {
        if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
        if (ArrayBuffer.isView(value)) return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
        return value;
      });
    } finally {
      db.close();
    }
  });
}

async function withReviewWorkspace(name, graph, scenario, { buildMaxRetries } = {}) {
  await withStudioBrowser(async (browser, base) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.route("https://piston-data.mojang.com/**", route => route.abort());
      await page.goto(base);
      await saved(page);
      await button(page, "新建建筑").click();
      await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(name);
      await button(page, "创建工程").click();
      await saved(page);
      const api = await authorizeWorkspace(page, base, name);
      await api.rpc("initialize", { protocolVersion: "2025-11-25",
        capabilities: { experimental: { voxelStudioWorkflow: { version: 1 } } },
        clientInfo: { name: "workflow-review-verdict", version: "1" } });
      const guards = async () => {
        const { projectId, revision, contextRevision } = await api.read("scene_context");
        return { projectId, revision, contextRevision };
      };
      const get = (args = {}) => api.read("domain_call", { domain: "workflow", action: "get", args: args });
      const step = async (nodeId, action = "execute", input, expectedError = false) => {
        const { run } = await get();
        return api.read("domain_call", { domain: "workflow", action: "step", args: { guards: await guards(), runId: run.runId, expectedRunVersion: run.runVersion, nodeId, action, input, compact: false, opId: randomUUID() } }, expectedError);
      };
      await api.read("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards: await guards(), graph, humanApproval: true } });
      await step(plot);
      const pendingPlot = await get();
      assert.equal(pendingPlot.run.nodeContract.approve.requiresHuman, true);
      assert.equal(offered(pendingPlot, plot, "approve"), undefined);
      const card = page.locator('[data-workflow-node="' + plot + '"]');
      if (!await card.isVisible()) await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
      await card.getByRole("button", { name: /^继续$|^批准$|确认地块规划/ }).first().click();
      await saved(page);
      await expect.poll(async () => (await get()).run.currentInstance).toBe(build);
      if (buildMaxRetries !== undefined) {
        const buildCard = page.locator('[data-workflow-node="' + build + '"]');
        await buildCard.locator("details.workflow-node-options summary").click();
        await buildCard.getByLabel("最大重试次数").selectOption(String(buildMaxRetries));
        await saved(page);
        await expect.poll(async () => (await get()).run.nodes[build].maxRetries).toBe(buildMaxRetries);
      }
      await step(build, "execute", floating);
      await step(review);
      await scenario({ api, get, step, storedState: () => storedWorkflowState(page) });
    } finally {
      await context.close();
    }
  });
}

test("OAuth MCP clients can replay the advertised rejection and then the repaired candidate approval", async t => {
  await withReviewWorkspace("Review verdict", hardReviewGraph(), async ({ api, get, step }) => {
    const blocked = await get();
    assert.equal(blocked.protocol.review.verdict.eligible, false);
    assert.deepEqual(blocked.protocol.review.verdict.reasons, ["error_issue"]);
    const fail = approval(blocked, "fail", ["fail"]);
    const denied = await step(review, "approve", { ...fail, verdict: "pass" }, true);
    assert.match(denied.error.message, /Hard inspection findings/);
    assert.deepEqual(await get(), blocked);
    await step(review, "approve", fail);
    assert.equal((await get()).run.currentInstance, build);
    assert.equal((await api.read("scene_state")).blockCount, 0);

    await step(build, "execute", grounded);
    await step(review);
    const eligible = await get();
    assert.equal(eligible.protocol.review.verdict.eligible, true);
    assert.deepEqual((await get({ compact: true })).run.nodeContract, eligible.run.nodeContract);
    assertCandidateSceneTools(eligible.run.nodeContract.hint);
    const pass = approval(eligible, "pass", ["pass", "fail"]);
    assert.notEqual(pass.candidateId, fail.candidateId);
    const selected = await get({ projectionNodeId: plot });
    assert.equal(selected.protocol.projectionNodeId, plot);
    assert.equal(selected.run.projectionContract.approve.requiresHuman, true);
    assert.deepEqual(selected.run.nodeContract, eligible.run.nodeContract);
    await step(review, "approve", pass);
    const complete = await get();
    assert.equal(complete.run.nodes[review].status, "succeeded");
    assert.equal(complete.protocol.review.accepted, true);
    assert.equal((await api.read("scene_state")).blockCount, 1);
  });
  await assertStructuralReviewGuidance(t);
  await assertG2Guidance(t);
});

test("missing paired feedback offers an executable build rerun and a clean candidate is pass-only", async () => {
  const graph = hardReviewGraph();
  graph.edges = graph.edges.filter(edge => !(edge.from === review && edge.to === build && edge.type === "INSPECTION_REPORT"));
  await withReviewWorkspace("Review without feedback", graph, async ({ api, get, step, storedState }) => {
    const blocked = await get(), before = await storedState();
    assert.equal(blocked.protocol.review.verdict.eligible, false);
    noApproval(blocked);
    const rerun = offered(blocked, build, "rerun");
    assert.deepEqual(rerun, { nodeId: build, action: "rerun" });
    assert.match(blocked.run.nodeContract.hint, /nodeId=build\.whole and action=rerun/);
    assert.deepEqual((await get({ compact: true })).run.nodeContract, blocked.run.nodeContract);
    assertNoCandidateSceneTools(blocked.run.nodeContract.hint);
    const rejection = await step(review, "approve", { verdict: "fail", candidateId: blocked.protocol.candidate.candidateId }, true);
    assert.match(rejection.error.message, /feedback connection is unavailable/);
    assert.deepEqual(await get(), blocked);
    assert.equal(await storedState(), before);

    await step(rerun.nodeId, rerun.action);
    assert.equal((await get()).run.currentInstance, build);
    await step(build, "execute", grounded);
    await step(review);
    const clean = await get({ projectionNodeId: plot });
    const current = await get(), beforeFail = await storedState();
    assert.equal(current.protocol.review.verdict.eligible, true);
    const pass = approval(current, "pass", ["pass"]);
    assert.deepEqual(clean.run.nodeContract, current.run.nodeContract);
    assert.deepEqual(clean.run.availableCommands, current.run.availableCommands);
    const denied = await step(review, "approve", { ...pass, verdict: "fail" }, true);
    assert.match(denied.error.message, /feedback connection is unavailable/);
    assert.deepEqual(await get(), current);
    assert.equal(await storedState(), beforeFail);

    await step(review, "approve", pass);
    assert.equal((await get()).protocol.review.accepted, true);
    assert.equal((await api.read("scene_state")).blockCount, 1);
  });
});

test("exhausted build retries withdraw rejection and require authorized intervention", async () => {
  await withReviewWorkspace("Review retry exhaustion", hardReviewGraph(), async ({ api, get, step, storedState }) => {
    let pending = await get(), lastFail;
    const { maxRetries } = pending.run.nodes[build];
    assert.equal(maxRetries, 2);
    for (let retry = 0; retry < maxRetries; retry++) {
      lastFail = approval(pending, "fail", ["fail"]);
      await step(review, "approve", lastFail);
      await step(build, "execute", floating);
      await step(review);
      pending = await get();
    }

    assert.equal(pending.run.nodes[build].attempt, maxRetries + 1);
    assert.equal(pending.protocol.review.verdict.eligible, false);
    noApproval(pending);
    assert.equal(offered(pending, build, "rerun"), undefined);
    assert.equal(offered(pending, review, "rerun"), undefined);
    assert.match(pending.run.nodeContract.hint, /build\.whole retry limit reached.*authorized Studio user/i);
    assert.deepEqual((await get({ compact: true })).run.nodeContract, pending.run.nodeContract);
    assertNoCandidateSceneTools(pending.run.nodeContract.hint);
    const { candidateId } = pending.protocol.candidate;
    assert.notEqual(candidateId, lastFail.candidateId);
    const before = await storedState();
    // Keep current guards and candidate binding so rejection exercises the latest retry budget.
    const denied = await step(review, "approve", { ...lastFail, candidateId }, true);
    assert.match(denied.error.message, /build\.whole retry limit reached/);
    assert.deepEqual(await get(), pending);
    assert.equal(await storedState(), before);
    assert.equal((await api.read("scene_state")).blockCount, 0);
  }, { buildMaxRetries: 2 });
});
