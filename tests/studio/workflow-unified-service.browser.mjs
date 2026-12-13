import assert from "node:assert/strict";
import { test } from "node:test";
import { openPage, sandbox } from "./workflow-service-harness.mjs";
import { replicaFitoutGraph } from "./workflow-semantic-fixtures.mjs";
import { acceptedShell, attachPhoto } from "./workflow-replica-fixture.mjs";

const prefixIds = ["ref.photo", "plan.brief", "palette.roles", "plan.macro", "build.shell", "review.g2"];
const suffixEdges = replicaFitoutGraph().edges.filter(edge => !prefixIds.includes(edge.from) || !prefixIds.includes(edge.to));

function prefix(row) {
  const { run } = row;
  const pairs = (values, ids) => ids.map(id => [id, values[id]]);
  return { nodes: pairs(run.nodes, prefixIds), artifacts: pairs(run.artifacts, prefixIds),
    reference: run.artifacts["ref.photo"], checks: run.checkReceipts.filter(check => prefixIds.includes(check.nodeId)), evidence: run.replication,
    shellMarker: row.shellMarker, acceptance: row.execution.accepted["review.g2"] };
}

test("authentic G2 continues the same locked run through plan.rooms, build.interior and review.interior", async t => {
  const { context, page } = await sandbox(t);
  const { gate, graph } = await acceptedShell(page);
  const connected = await page.evaluate(graph => step("review.g2", "configure", { graph }, "user"), graph);
  assert.equal(connected.run.runId, gate.committed.run.runId);
  assert.equal(connected.run.currentInstance, "plan.rooms");
  assert.equal(connected.revision, gate.committed.revision);
  assert.deepEqual(connected.run.graph.edges.filter(edge => prefixIds.includes(edge.from) && prefixIds.includes(edge.to)),
    gate.committed.run.graph.edges);
  assert.deepEqual(connected.run.graph.edges.filter(edge => !prefixIds.includes(edge.from) || !prefixIds.includes(edge.to)),
    suffixEdges);

  const missingOrStale = await page.evaluate(async () => {
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const db = await openProjectDatabase();
    const head = await new Promise((resolve, reject) => {
      const request = db.transaction("projects").objectStore("projects").get(read().projectId);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const original = await new Promise((resolve, reject) => {
      const request = db.transaction("projectEdits").objectStore("projectEdits").get(head.headEditId);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // Inject damaged persisted locks into the real G2 edit while preserving the project and run guards.
    async function write(edit) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("projectEdits", "readwrite");
        tx.objectStore("projectEdits").put(edit);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      await reload();
    }
    const missing = structuredClone(original), stale = structuredClone(original);
    delete missing.workflow.scopeLock;
    stale.workflow.scopeLock.baseMarker = stale.workflow.shellLock.baseMarker = "another-shell";
    const before = await persisted();
    const results = [];
    try {
      for (const edit of [missing, stale]) {
        await write(edit);
        results.push(await step("plan.rooms", "execute", { useExample: true }).then(() => null, error => error.message));
      }
      return { results, before, after: await persisted() };
    } finally {
      await write(original);
    }
  });
  for (const error of missingOrStale.results) assert.match(error, /G2.*shell|shell.*G2/i);
  assert.deepEqual(missingOrStale.after, missingOrStale.before);

  const reopened = await openPage(context);
  await reopened.evaluate(() => reload());
  const denied = await reopened.evaluate(async graph => {
    const tryStep = (id, action, input) => step(id, action, input, "user").then(() => null, error => error.message);
    const before = await persisted(), beforeScene = scene(), beforeProject = read();
    const damaged = { ...graph, edges: graph.edges.filter(({ from, to }) => from !== "ref.photo" || to !== "plan.macro") };
    const pack = structuredClone(before.artifacts["ref.photo"].reference);
    pack.checklist[0].label = "Alter the approved facade check";
    const attempts = [
      await tryStep("review.g2", "configure", { graph: damaged }),
      await tryStep("ref.photo", "configure", { operation: "reference", pack, budgets: [] }),
    ];
    for (const id of ["plan.brief", "palette.roles", "plan.macro", "build.shell", "review.g2"]) {
      attempts.push(await tryStep(id, "rollback"), await tryStep(id, "rerun"));
    }
    return { attempts, before, after: await persisted(), beforeScene, afterScene: scene(), beforeProject, afterProject: read(),
      discovery: (await invoke("workflow.get", {}, "user")).run };
  }, graph);
  for (const error of denied.attempts) assert.match(error, /roll back|locked|exterior|committed|strict|evidence connections|fixed workflow|replication repair|g0/i);
  assert.deepEqual(denied.after, denied.before);
  assert.deepEqual(denied.afterScene, denied.beforeScene);
  assert.deepEqual(denied.afterProject, denied.beforeProject);
  assert.equal(denied.discovery.currentInstance, "plan.rooms");
  assert.ok(denied.discovery.availableCommands.some(command => command.nodeId === "plan.rooms" && command.action === "execute"));
  assert.ok(!denied.discovery.availableCommands.some(command =>
    prefixIds.includes(command.nodeId) && ["execute", "rerun", "rollback", "approve"].includes(command.action)));

  const result = await reopened.evaluate(async () => {
    const { readWorkflowExecutionState } = await import("/src/workflowExecutionStorage.ts");
    const snapshot = () => readWorkflowExecutionState(read().projectId).then(({ run }) => run);
    const samePoint = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
    const blockAt = position => read().blocks.find(block => samePoint(block, position))?.state ?? "minecraft:air";
    const xyz = point => [point.x, point.y, point.z].join(",");
    const n6 = await draftRooms();
    const { interior } = (await persisted()).artifacts["plan.rooms"];
    if (!interior) throw new Error(n6.run.nodes["plan.rooms"].error ?? "plan.rooms produced no interior.");
    const permit = interior.permits[0], cell = permit.boxes[0].min;
    const adjacent = { ...cell, x: cell.x - 1 };
    const originalStates = [blockAt(cell), blockAt(adjacent)];
    await approve("plan.rooms");
    const permitPage = await invoke("workflow.get", { layout: { nodeId: "plan.rooms", collection: "permits" } });
    const { run: active } = await invoke("workflow.get", {}, "user");
    const advertised = active.availableCommands.some(command => command.nodeId === "build.interior" && command.action === "configure");
    const settings = await step("build.interior", "configure", { maxRetries: 4 }, "user");
    const first = await buildHouse("build.interior");
    if (first.run.nodes["build.interior"].error) throw new Error(first.run.nodes["build.interior"].error);
    const n8 = await step("review.interior");
    const beforeRepair = { project: read(), row: await snapshot() };
    const deny = input => step("review.interior", "rerun", input).then(() => null, error => error.message);
    const exteriorGuide = await deny({ guideIds: ["shell"] });
    const exteriorPart = await deny({ partIds: ["shell"] });
    const afterDeniedRepairs = await snapshot();
    const repair = await step("review.interior", "rerun", { partIds: ["ground-room"], feedback: "Move the bookshelf away from the entrance." });
    const afterRepair = await snapshot();
    const guide = interior.guides.find(guide => guide.guideId === "ground-room").boxes[0];
    const furniture = { x: guide.min.x + 2, y: guide.min.y, z: guide.max.z - 2 };
    const retried = await step("build.interior", "execute", { guideId: "ground-room", partId: "ground-room",
      code: `voxel.block(${xyz(furniture)}, "@furniture")` });
    const rechecked = await step("review.interior");
    const completed = await approve("review.interior");
    return { n6, interior, permitPage, originalStates, advertised, retries: settings.run.nodes["build.interior"].maxRetries, first, n8, exteriorGuide, exteriorPart, afterDeniedRepairs,
      beforeRepair, repair, afterRepair, retried,
      rechecked, completed, project: read(), scene: scene(),
      row: await snapshot(), cell, finalStates: [blockAt(cell), blockAt(adjacent), blockAt(furniture)] };
  });
  assert.equal(result.advertised, true);
  assert.equal(result.retries, 4);
  assert.equal(result.n6.run.nodes["plan.rooms"].status, "awaiting_review");
  assert.equal(result.interior.baseMarker, gate.scene.shellLock.baseMarker);
  assert.equal(result.interior.permits.length, 1);
  assert.deepEqual(result.permitPage.items, result.interior.permits);
  assert.equal(result.interior.permits[0].hostPartId, "upper-floor");
  assert.equal(result.interior.permits[0].purpose, "stairwell");
  assert.equal(result.first.run.nodes["build.interior"].status, "awaiting_review");
  assert.equal(result.n8.run.artifacts["review.interior"].report.hardErrors, 0);
  assert.match(result.exteriorGuide, /guideIds.*free exterior layout/i);
  assert.match(result.exteriorPart, /parts from the current candidate/i);
  assert.deepEqual(result.afterDeniedRepairs, result.beforeRepair.row);
  assert.equal(result.repair.run.currentInstance, "build.interior");
  assert.deepEqual(result.repair.run.nodes["build.interior"].stalePartIds, ["ground-room"]);
  assert.equal(result.repair.run.nodes["review.interior"].status, "stale");
  assert.equal(result.repair.run.feedback["build.interior"], "Move the bookshelf away from the entrance.");
  assert.equal(result.repair.revision, result.beforeRepair.project.revision);
  assert.deepEqual(result.afterRepair.run.nodes["plan.rooms"], result.beforeRepair.row.run.nodes["plan.rooms"]);
  assert.deepEqual(result.afterRepair.run.artifacts["plan.rooms"], result.beforeRepair.row.run.artifacts["plan.rooms"]);
  assert.equal(result.retried.run.nodes["build.interior"].status, "awaiting_review");
  assert.notEqual(result.retried.run.artifacts["build.interior"].candidate.candidateId, result.first.run.artifacts["build.interior"].candidate.candidateId);
  assert.deepEqual(result.retried.run.artifacts["build.interior"].candidate.affectedPartIds, result.first.run.artifacts["build.interior"].candidate.affectedPartIds);
  assert.equal(result.rechecked.run.artifacts["review.interior"].report.hardErrors, 0);
  assert.equal(result.completed.run.nodes["review.interior"].status, "succeeded");
  assert.equal(result.completed.run.currentInstance, null);
  assert.equal(result.completed.run.runId, gate.committed.run.runId);
  assert.equal(result.project.workflowMode, "strict_replication");
  assert.equal(result.project.revision, result.beforeRepair.project.revision + 1);
  assert.equal(result.project.timeline.position, result.beforeRepair.project.timeline.position + 1);
  for (const row of [result.beforeRepair.row, result.afterRepair, result.row]) assert.deepEqual(prefix(row), prefix(gate.row));
  assert.deepEqual(result.scene.shellLock, gate.scene.shellLock);
  assert.deepEqual(result.scene.scopeLock, gate.scene.scopeLock);
  assert.deepEqual(result.scene.macro, gate.scene.macro);
  assert.deepEqual(result.originalStates, ["minecraft:oak_planks", "minecraft:oak_planks"]);
  assert.deepEqual(result.finalStates, ["minecraft:air", "minecraft:oak_planks", "minecraft:bookshelf"]);
  const positionKey = ({ x, y, z }) => [x, y, z].join(",");
  const finalBlocks = new Map(result.project.blocks.map(block => [positionKey(block), block]));
  const apertureBoxes = result.interior.permits.flatMap(permit => permit.boxes);
  for (const block of gate.project.blocks) {
    const authorized = apertureBoxes.some(({ min, max }) => ["x", "y", "z"].every(
      axis => min[axis] <= block[axis] && block[axis] <= max[axis]));
    if (!authorized) assert.deepEqual(finalBlocks.get(positionKey(block)), block, "locked block " + positionKey(block));
  }
  const { x, y, z } = result.cell;
  const carved = result.scene.ownership.find(part => part.partId === "stair").spans.find(span =>
    span.start.y === y && span.start.z === z && span.start.x <= x && span.start.x + span.length > x);
  assert.equal(carved.state, "minecraft:air");
  assert.ok(carved.under.some(layer => layer.partId === "upper-floor" && layer.state === "minecraft:oak_planks"));
});

test("strict interior accepts only current aperture permits for the exact owned host cells", async t => {
  const { page } = await sandbox(t);
  const { graph } = await acceptedShell(page);
  const result = await page.evaluate(async graph => {
    const reject = promise => promise.then(() => null, error => error.message);
    const xyz = point => [point.x, point.y, point.z].join(",");
    await step("review.g2", "configure", { graph }, "user");
    await draftRooms();
    const { interior } = (await persisted()).artifacts["plan.rooms"];
    const permit = interior.permits[0], cell = permit.boxes[0].min;
    const outsidePermit = { ...cell, y: cell.y + 1 };
    const beforeApproval = { run: await persisted(), project: read(), scene: scene() };
    const stale = structuredClone(interior), wrongHost = structuredClone(interior), outsideHost = structuredClone(interior);
    stale.permits[0].baseMarker = "stale-aperture";
    wrongHost.permits[0].hostPartId = "shell";
    outsideHost.permits[0].boxes[0].min.y++;
    outsideHost.permits[0].boxes[0].max.y++;
    const approvals = [];
    for (const invalid of [stale, wrongHost, outsideHost]) {
      approvals.push(await reject(step("plan.rooms", "approve", { interior: invalid }, "user")));
    }
    const afterApprovals = { run: await persisted(), project: read(), scene: scene() };
    await approve("plan.rooms");
    const before = { project: read(), scene: scene() };
    const failures = [];
    for (const code of [
      `voxel.block(${xyz(cell)}, "@furniture")`,
      `voxel.carve("missing-permit", ${xyz(cell)})`,
      `voxel.carve(${JSON.stringify(permit.apertureId)}, ${xyz(outsidePermit)})`,
    ]) {
      if (failures.length) await step("build.interior", "rerun");
      const failed = await step("build.interior", "execute", { guideId: "stair", partId: "stair", code });
      failures.push({ node: failed.run.nodes["build.interior"], candidate: failed.run.artifacts["build.interior"] });
    }
    return { approvals, beforeApproval, afterApprovals, before, failures, after: { project: read(), scene: scene() } };
  }, graph);
  for (const [index, reason] of [/permit.*accepted shell/i, /host kind/i, /outside the host's owned cells/i].entries()) {
    assert.match(result.approvals[index], reason);
  }
  assert.deepEqual(result.afterApprovals, result.beforeApproval);
  for (const [index, reason] of [/shell locked/i, /invalid or stale aperture permit/i, /outside aperture/i].entries()) {
    const { node, candidate } = result.failures[index];
    assert.equal(node.status, "failed");
    assert.match(node.error, reason);
    assert.equal(candidate, undefined);
  }
  assert.deepEqual(result.after, result.before);
});

for (const connected of [false, true]) {
  test(`free style consumers and review.shell → plan.shell feedback respect ${connected ? "connected" : "disconnected"} wires`, async t => {
    const { page } = await sandbox(t);
    await page.evaluate(async connected => {
      await seed();
      const graph = structuredClone(authoredShellGraph({ roles: true, style: true, layoutFeedback: connected }));
      if (connected) graph.edges.push({ from: "ref.style", to: "plan.shell", type: "STYLE_REFERENCE" });
      else graph.edges = graph.edges.filter(edge => edge.type !== "STYLE_REFERENCE");
      await create(graph, { humanApproval: true });
    }, connected);
    const pack = await attachPhoto(page, "style");
    const cue = "Warm red brick trim";
    pack.checklist = [{ checkId: "brick-trim", label: cue, priority: "P1", layer: "build", refId: pack.references[0].refId,
      refBox: { x: 0.15, y: 0.15, width: 0.7, height: 0.7 }, expected: { kind: "enum", value: "brick" }, guideIds: ["shell"] }];
    const styleEdges = ["plan.brief", "plan.shell"].map(to => ({ from: "ref.style", to, type: "STYLE_REFERENCE" }));
    const result = await page.evaluate(async pack => {
      const { workflowStyleContext } = await import("/src/workflowExecution.ts");
      const styled = await step("ref.style", "configure", { operation: "reference", pack, budgets: [] });
      await bindHousePalette();
      await step("plan.shell", "execute", { macro: starterMacro(read().size) });
      const planned = await persisted();
      const discovery = await readRun();
      await approve("plan.shell");
      await buildHouse("build.shell");
      const reviewed = await step("review.shell");
      const before = { run: await persisted(), project: read(), scene: scene() };
      const rerun = await step("review.shell", "rerun", { guideIds: ["shell"], feedback: "Revise the selected facade guide." })
        .then(value => ({ value }), error => ({ error: error.message }));
      const after = { run: await persisted(), project: read(), scene: scene() };
      return { styled, planned, discovery, reviewed, before, rerun, after,
        styleContexts: ["plan.brief", "plan.shell"].map(id => workflowStyleContext(planned, id)) };
    }, pack);
    const { styled, planned, discovery, reviewed, before, rerun, after } = result;
    assert.equal(styled.run.nodes["ref.style"].status, "succeeded");
    assert.equal(planned.artifacts["ref.style"].reference.mode, "style");
    const { refId, facing, source } = pack.references[0];
    const styleContext = connected ? { references: [{ refId, facing, source }], cues: [cue] } : undefined;
    assert.deepEqual(result.styleContexts, [styleContext, styleContext]);
    assert.equal(planned.artifacts["plan.brief"].styleContext, undefined);
    assert.equal(planned.artifacts["plan.shell"].styleContext, undefined);
    assert.equal(discovery.run.currentInstance, "plan.shell");
    assert.equal(discovery.run.instances.find(instance => instance.id === "ref.style").status, "succeeded");
    assert.deepEqual(discovery.run.connections.filter(edge => edge.type === "STYLE_REFERENCE"), connected ? styleEdges : []);
    if (connected) assert.deepEqual(discovery.run.styleReference, { recipients: ["plan.brief", "plan.shell"], references: pack.references, cues: [cue] });
    else assert.equal(discovery.run.styleReference, undefined);
    assert.equal(reviewed.run.nodes["review.shell"].status, "awaiting_review");
    assert.equal(reviewed.run.artifacts["review.shell"].report.hardErrors, 0);
    if (!connected) {
      assert.match(rerun.error, /重新连接审查与布局/);
      assert.deepEqual(after, before);
      return;
    }
    assert.equal(rerun.value.run.currentInstance, "plan.shell");
    assert.deepEqual(rerun.value.run.nodes["plan.shell"].staleGuideIds, ["shell"]);
    assert.equal(rerun.value.run.nodes["build.shell"].status, "stale");
    assert.equal(rerun.value.run.nodes["review.shell"].status, "stale");
    assert.equal(rerun.value.run.feedback["plan.shell"], "Revise the selected facade guide.");
    assert.deepEqual(after.run.artifacts["plan.brief"], before.run.artifacts["plan.brief"]);
    assert.deepEqual(after.run.artifacts["palette.roles"], before.run.artifacts["palette.roles"]);
    assert.deepEqual(after.project, before.project);
    assert.deepEqual(after.scene, before.scene);

    const repaired = await page.evaluate(async () => {
      const macro = structuredClone(scene().macro);
      macro.guides.find(guide => guide.guideId === "shell").name = "Revised facade";
      const draft = await step("plan.shell", "execute", { macro });
      const pending = { project: read(), scene: scene() };
      const approved = await approve("plan.shell");
      return { draft, pending, approved, scene: scene(), project: read(), macro };
    });
    assert.equal(repaired.draft.run.nodes["plan.shell"].status, "awaiting_review");
    assert.deepEqual(repaired.pending, { project: before.project, scene: before.scene });
    assert.equal(repaired.approved.run.nodes["plan.shell"].status, "succeeded");
    assert.equal(repaired.approved.run.currentInstance, "build.shell");
    assert.deepEqual(repaired.scene.macro, repaired.macro);
    assert.deepEqual(repaired.scene.ownership, before.scene.ownership);
    assert.equal(repaired.project.revision, before.project.revision + 1);
  });
}

test("free plan.shell expansion remains a draft until the Studio user explicitly confirms it", async t => {
  const { context, page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 8, height: 8, length: 8 }, false);
    await create(authoredShellGraph(), { humanApproval: true });
    const before = { project: read(), scene: scene() };
    const macro = { front: "+z", storeys: [], bays: [], guides: [
      { guideId: "annex", name: "Annex", kind: "mass", boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 11, y: 9, z: 13 } }] },
    ] };
    const draft = await step("plan.shell", "execute", { macro });
    const beforeDenials = await persisted();
    const reject = promise => promise.then(() => null, error => error.message);
    const agent = await reject(step("plan.shell", "approve", { confirmExpansion: true }));
    const implicit = await reject(approve("plan.shell"));
    const declined = await reject(step("plan.shell", "approve", { confirmExpansion: false }, "user"));
    const edited = structuredClone(macro);
    edited.guides[0].boxes[0].max = { x: 14, y: 10, z: 15 };
    return { before, edited, draft, agent, implicit, declined, beforeDenials, afterDenials: await persisted(),
      beforeApproval: { project: read(), scene: scene() } };
  });
  assert.equal(result.draft.run.nodes["plan.shell"].status, "awaiting_review");
  assert.deepEqual(result.draft.run.artifacts["plan.shell"].requiredBounds, { width: 12, height: 10, length: 14 });
  assert.match(result.agent, /studio user|human/i);
  assert.match(result.implicit, /expansion/i);
  assert.match(result.declined, /expansion/i);
  assert.deepEqual(result.beforeDenials, result.afterDenials);
  assert.deepEqual(result.beforeApproval, result.before);

  const reopened = await openPage(context);
  const committed = await reopened.evaluate(async macro => {
    await reload();
    const request = await args("plan.shell", "approve", { macro, confirmExpansion: true });
    const approval = await invoke("workflow.step", request, "user");
    const replay = await invoke("workflow.step", request, "user");
    return { approval, replay, project: read(), scene: scene() };
  }, result.edited);
  assert.equal(committed.approval.run.runId, result.draft.run.runId);
  assert.equal(committed.approval.run.nodes["plan.shell"].status, "succeeded");
  assert.equal(committed.approval.run.currentInstance, "build.shell");
  assert.deepEqual(committed.replay, committed.approval);
  assert.deepEqual(committed.project.size, { width: 15, height: 11, length: 16 });
  assert.equal(committed.project.expandable, false);
  assert.equal(committed.project.revision, result.before.project.revision + 1);
  assert.equal(committed.project.timeline.position, result.before.project.timeline.position + 1);
  assert.deepEqual(committed.scene.macro, result.edited);
});

test("replication preplans interior before shell construction, binds the accepted plan and commits review.interior", async t => {
  const { page, context } = await sandbox(t);
  const { gate } = await acceptedShell(page, true);
  const plan = gate.row.run.artifacts["plan.rooms"].interior;
  assert.match(plan.baseMarker, /^macro:[0-9a-f]{64}$/);
  assert.deepEqual(plan.permits, []);
  assert.deepEqual(gate.scene.interiorPlan, plan);
  assert.ok(gate.row.sceneNodes.includes("plan.rooms"));
  assert.deepEqual(gate.scene.interior, { ...plan, baseMarker: gate.scene.shellLock.baseMarker });
  const reopened = await openPage(context);
  const finished = await reopened.evaluate(async () => {
    await reload();
    for (const id of ["build.interior", "review.interior"]) {
      const next = id === "build.interior" ? await buildHouse(id) : await step(id);
      if (!next.run || next.run.nodes[id].error) throw new Error(next.error?.message ?? next.run.nodes[id].error);
    }
    return await step("review.interior", "approve", { verdict: "pass" }, "user");
  });
  assert.equal(finished.run.nodes["review.interior"].status, "succeeded");
  assert.equal(finished.run.currentInstance, null);
});

for (const material of ["oak_door", "bricks"]) {
  test("review.shell inspects a preconstruction entrance built with " + material, async t => {
    const { page } = await sandbox(t);
    const result = await page.evaluate(async material => {
      const { starterJobs, starterJobSource } = await import("/src/workflowStarterProgram.ts");
      await seed();
      await create(preplannedShellGraph(), { humanApproval: true });
      await bindHousePalette();
      await step("plan.shell", "execute", { macro: starterMacro(read().size) });
      await approve("plan.shell");
      await draftRooms({ preplan: true });
      await approve("plan.rooms");
      const published = scene();
      const palette = (await persisted()).artifacts["palette.roles"].palette;
      const jobs = starterJobs("exterior", published, palette);
      const shell = jobs.find(job => job.partId === "shell");
      const { position } = published.interiorPlan.portals.find(portal => portal.to === "outside");
      const cells = [0, 1].map(dy => ({ ...position, y: position.y + dy }));
      for (const [index, cell] of cells.entries()) {
        const state = material === "oak_door"
          ? "minecraft:oak_door[facing=south,half=" + (index ? "upper" : "lower") + ",hinge=left,open=false,powered=false]"
          : "minecraft:bricks";
        shell.cells.push({ position: cell, state });
      }
      const built = await step("build.shell", "execute", { jobs: jobs.map(job => ({
        partId: job.partId, guideId: job.guideId, code: starterJobSource(job, published).code,
      })) });
      if (built.run.nodes["build.shell"].error) throw new Error(built.run.nodes["build.shell"].error);
      await step("review.shell");
      const report = (await persisted()).artifacts["review.shell"].report;
      const denial = await approve("review.shell").then(() => null, error => error.message);
      return { report, denial, cells, lock: scene().shellLock, blocks: read().blocks, status: (await persisted()).nodes["review.shell"].status };
    }, material);
    const findings = result.report.issues.filter(issue => issue.rule === "door_clearance");
    if (material === "oak_door") {
      assert.deepEqual(findings, []);
      assert.equal(result.denial, null);
      assert.equal(result.status, "succeeded");
      assert.ok(result.lock?.partIds.includes("shell"));
      for (const cell of result.cells) assert.ok(result.blocks.some(block =>
        block.x === cell.x && block.y === cell.y && block.z === cell.z && block.state.startsWith("minecraft:oak_door[")));
    } else {
      assert.deepEqual(findings.map(issue => issue.positions[0]), result.cells);
      assert.ok(findings.every(issue => issue.severity === "error" && issue.repairNode === "build.shell"));
      assert.match(result.denial, /inspection findings|检查|修复/i);
      assert.equal(result.lock, undefined);
      assert.ok(result.blocks.every(block => block.state !== "minecraft:bricks"));
    }
  });
}
