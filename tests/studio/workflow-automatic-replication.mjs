import assert from "node:assert/strict";
import { test } from "node:test";
import { openPage, sandbox } from "./workflow-service-harness.mjs";
import { calibrationPhoto } from "./workflow-replication-calibration.mjs";
import { viteFsUrl } from "../support/test-host.mjs";

const photos = async (page, front) => page.evaluate(async front => {
  const attach = async (facing, color, crop, image) => {
    const { nodeId, action, ...guards } = await args("ref.photo");
    const canvas = Object.assign(document.createElement("canvas"), { width: 120, height: 96 });
    const drawing = canvas.getContext("2d");
    drawing.fillStyle = color;
    drawing.fillRect(20, 10, 80, 76);
    return (await invoke("workflow.attach_reference", { ...guards,
      image: { base64: image ?? canvas.toDataURL().split(",")[1], facing, ...(crop && { crop }) } })).asset;
  };
  return [await attach("front", "brown", { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, front), await attach("right", "orange")];
}, front);

async function publishReview(page, nodeId) {
  const fixture = viteFsUrl(new URL("./workflow-read-fixture.mjs", import.meta.url));
  const published = await page.evaluate(async fixture => {
    await reload();
    if (window.reader) await reader.open();
    else await (await import(fixture)).installReader();
    await reader.publish();
    const { run } = await reader.dispatch("domain_call", { domain: "workflow", action: "get", args: {} },
      undefined, check => { window.verifyReviewDelivery = check; });
    return { node: run.currentInstance, version: run.runVersion };
  }, fixture);
  assert.equal(published.node, nodeId);
  return published.version;
}

// Keep the reader's publication fixed until the writer has advanced the durable review.
async function assertReviewChanged(page, version) {
  const observed = await page.evaluate(async () => {
    const { head } = reader.binding;
    const { readWorkflowReadStamp } = await import("/src/libraryStorage.ts");
    const durable = await readWorkflowReadStamp(head.id);
    const before = { ...reader.counters };
    const requests = [reader.get({}), reader.get({ compact: true }), verifyReviewDelivery()];
    const outcomes = await Promise.allSettled(requests);
    return { sameGeneration: durable.head.generation === head.generation, version: reader.binding.workflow.runVersion,
      durableVersion: durable.runVersion, errors: outcomes.map(outcome => outcome.reason?.message),
      keys: reader.counters.keys - before.keys, rows: reader.counters.runs - before.runs };
  });
  assert.equal(observed.sameGeneration, true);
  assert.equal(observed.version, version);
  assert.ok(observed.durableVersion > version);
  for (const error of observed.errors) assert.match(error, /Workflow or project changed/);
  assert.equal(observed.keys, 3);
  assert.equal(observed.rows, 0);
  return observed;
}

test("automatic replication discovers and consumes G0, expanded G1 and signed G2 across cold reads", async t => {
  const { context, page } = await sandbox(t);
  const empty = await page.evaluate(async () => {
    await seed({ width: 8, height: 8, length: 8 }, true, []);
    await create(strictPhotoGraph());
    const { advanceWorkflow, workflowAdvanceTransport } = await import("/src/workflowAdvance.ts");
    return advanceWorkflow({ ...workflowAdvanceTransport(invoke, "provider"), signal: new AbortController().signal });
  });
  assert.equal(empty.reason, "input_required");
  assert.equal(empty.state.run.replicationProgress.reason.code, "missing_reference");
  const assets = await photos(page);
  const atG1 = await page.evaluate(async () => {
    const reject = promise => promise.then(() => "", error => error.message);
    const before = await readRun();
    const impersonation = await reject(step("ref.photo", "approve", { operation: "G0", actorId: "studio-user" }, "provider"));
    const unauthenticated = await reject(invoke("workflow.step", await args("ref.photo", "approve", { operation: "G0" }), "guest"));
    const { advanceWorkflow, workflowAdvanceTransport } = await import("/src/workflowAdvance.ts");
    const transport = workflowAdvanceTransport(invoke, "provider");
    const writes = [];
    let pending;
    const locked = await advanceWorkflow({ ...transport, signal: new AbortController().signal,
      step: async (request, signal) => {
        const result = await transport.step(request, signal);
        writes.push(result);
        if (request.action === "configure") pending = await readRun();
        return result;
      } });
    const pack = (await persisted()).artifacts["ref.photo"].reference;
    await example("plan.brief");
    await example("palette.roles");
    const macro = { front: "+z", storeys: [], guides: [{ guideId: "tower", kind: "mass", name: "Tower",
      boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 5, y: 9, z: 5 } }] }] };
    await step("plan.macro", "execute", { macro }, "mcp");
    return { before, draft: writes[0], pending, locked, pack, impersonation, unauthenticated, size: read().size };
  });
  assert.deepEqual(atG1.before.run.replicationProgress.next, { action: "configure", input: { operation: "reference" } });
  assert.equal(atG1.draft.run.nodes["ref.photo"].status, "awaiting_review");
  assert.ok(atG1.pending.run.availableCommands.some(command => command.operation === "G0"));
  assert.equal(atG1.locked.reason, "input_required");
  assert.equal(atG1.locked.state.run.currentInstance, "plan.brief");
  assert.match(atG1.impersonation, /unknown field/);
  assert.match(atG1.unauthenticated, /unknown workflow caller/i);
  assert.equal(atG1.pack.references.length, 2);
  for (const [index, item] of atG1.pack.checklist.entries()) {
    const source = assets.find(asset => asset.refId === item.refId);
    assert.ok(source);
    assert.equal(atG1.pack.references[index].sha256, source.sha256);
    assert.equal(item.layer, "build");
    assert.match(item.label, /待评估/);
    assert.deepEqual(item.guideIds, []);
    assert.equal(item.geometry, undefined);
    assert.deepEqual(item.refBox, source.crop ?? { x: 0, y: 0, width: 1, height: 1 });
  }
  assert.equal(atG1.size.height, 8);
  await publishReview(page, "plan.macro");
  const constrained = await page.evaluate(async () => {
    reader.scope({ contextRevision: 1, writeRange: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } } });
    return (await reader.get({ compact: true })).stopReason;
  });
  assert.equal(constrained.code, "layout_constraints");
  assert.match(constrained.message, /scope|range|selection/i);
  const cold = await openPage(context);
  const broken = await cold.evaluate(async () => {
    await reload();
    const reads = await Promise.all(["user", "mcp", "provider"].map(caller => invoke("workflow.get", {}, caller)));
    const fresh = reads[0].run.replicationProgress.next;
    const forged = await step("plan.macro", "approve", { operation: "G1", confirmExpansion: true }, "user")
      .then(() => "", error => error.message);
    const g1 = await step("plan.macro", fresh.action, fresh.input, "user");
    const expanded = read();
    const rejected = await step("build.shell", "execute", {});
    const preflight = await persisted();
    const input = { jobs: [{ partId: "tower-stone", guideId: "tower", code: 'voxel.block(6,0,2,"stone")' }] };
    const request = { ...await args("build.shell", "execute", input), compact: false };
    const failure = await invoke("workflow.step", request);
    const savedFailure = await persisted();
    return { reads, forged, g1, expanded, rejected, preflight, input, request, failure, savedFailure, after: read(), scene: scene() };
  });
  assert.equal(broken.rejected.error.code, "invalid_workflow_input");
  assert.equal(broken.preflight.runVersion, broken.g1.run.runVersion);
  assert.equal(broken.preflight.nodes["build.shell"].attempt, 0);
  assert.equal(broken.failure.status, "failed");
  assert.match(broken.failure.inputError.message, /scope|outside|bounds/i);
  assert.deepEqual(broken.failure.inputError.recovery, { retryable: true, next: "rerun_then_execute",
    expectedRunVersion: broken.failure.run.runVersion, opId: "new" });
  assert.ok(broken.failure.inputError.message.length <= 1024);
  assert.equal(broken.savedFailure.runVersion, broken.preflight.runVersion + 2);
  assert.equal(broken.savedFailure.nodes["build.shell"].attempt, 1);
  assert.equal(broken.savedFailure.artifacts["build.shell"], undefined);
  assert.deepEqual(broken.after, broken.expanded);
  assert.equal(broken.scene.scopeLock, undefined);

  const recoveredPage = await openPage(context);
  const completed = await recoveredPage.evaluate(async ({ request, input }) => {
    await reload();
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const full = await readRun();
    const compact = await invoke("workflow.get", { compact: true });
    const failureReplay = await invoke("workflow.step", request);
    const failureCollision = await reject(invoke("workflow.step", { ...request, input: {} }));
    const rerun = { ...await args("build.shell", "rerun", {}), compact: true };
    const oldVersion = await reject(invoke("workflow.step", { ...rerun, opId: crypto.randomUUID(), expectedRunVersion: request.expectedRunVersion }));
    scope.contextRevision++;
    const oldGuards = await reject(invoke("workflow.step", { ...rerun, opId: crypto.randomUUID() }));
    scope.contextRevision--;
    const injected = [];
    for (const input of [{ feedback: "outside" }, { guideIds: [] }, { partIds: [] }, { candidateId: "fake" }, { operation: "rerun" }]) {
      injected.push(await reject(invoke("workflow.step", { ...rerun, opId: crypto.randomUUID(), input })));
    }
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const db = await openProjectDatabase();
    const put = row => new Promise((resolve, reject) => {
      const tx = db.transaction("workflowRuns", "readwrite");
      tx.objectStore("workflowRuns").put(row);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const storage = libraryStorage();
    const row = await storage.get("workflowRuns", read().projectId);
    const invalidG1 = structuredClone(row);
    delete invalidG1.run.replication.layoutApproval;
    await put(invalidG1);
    const expired = await readRun();
    const expiredG1 = await reject(invoke("workflow.step", { ...rerun, opId: crypto.randomUUID() }));
    await put(row);
    const failedRow = await storage.get("workflowRuns", read().projectId);
    const ready = await invoke("workflow.step", rerun);
    const rerunReplay = await invoke("workflow.step", rerun);
    const rerunCollision = await reject(invoke("workflow.step", { ...rerun, input }));
    const readyRow = await storage.get("workflowRuns", read().projectId);
    const afterRerun = read();
    const built = await fullStep("build.shell", "execute", {
      jobs: [{ partId: "tower-stone", guideId: "tower", code: 'voxel.box(2,0,2,5,9,5,"stone")' }],
    });
    if (built.run.nodes["build.shell"].error) throw new Error(built.run.nodes["build.shell"].error);
    await step("review.g2");
    const gate = (await readRun()).run;
    const original = await persisted();
    const earlierGuards = await args("review.g2", "approve", { operation: "G2" });
    scope.contextRevision++;
    scope.writeRange = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
    const narrowed = await invoke("workflow.get", {}, "mcp");
    const expiredScope = await reject(invoke("workflow.step", earlierGuards, "mcp"));
    const currentScope = await reject(step("review.g2", "approve", { operation: "G2" }, "mcp"));
    const unchanged = JSON.stringify(original) === JSON.stringify(await persisted());
    scope.contextRevision++;
    scope.writeRange = null;
    const noVisual = await step("review.g2", "approve", { operation: "G2", receipt: {} }, "provider")
      .then(() => "", error => error.message);
    const approval = await args("review.g2", "approve", gate.replicationProgress.next.input);
    const [done, replay] = await Promise.all(["provider", "provider"].map(caller => invoke("workflow.step", approval, caller)));
    const { loadProject } = await import("/src/storage.ts");
    const saved = await libraryStorage().get("workflowRuns", read().projectId);
    const project = await loadProject(read().projectId);
    const history = SceneHistory.fromSnapshot(project.snapshot);
    const review = await invoke("workflow.get", { review: { scopeId: "root" } });
    return { full, compact, failureReplay, failureCollision, oldVersion, oldGuards, injected, expired, expiredG1, failedRow,
      ready, rerunReplay, rerunCollision, readyRow, afterRerun, built, gate, noVisual, narrowed, expiredScope, currentScope,
      unchanged, done, replay, saved, scene: scene(), review,
      cursor: read().timeline.position, authors: saved.execution.history.map(({ position }) => history.entryMeta(position).author) };
  }, { request: broken.request, input: broken.input });
  for (const { run } of broken.reads) {
    assert.ok(run.availableCommands.some(command => command.operation === "G1"));
    assert.deepEqual(run.nodeContract.approve.exampleInput, { operation: "G1" });
  }
  assert.match(broken.forged, /unknown field/);
  assert.match(completed.noVisual, /unknown field/);
  assert.equal(broken.expanded.size.height, 10);
  const { full, compact: { run: compact, status: compactStatus }, failedRow, ready, readyRow } = completed;
  const rerunCommand = { nodeId: "build.shell", action: "rerun" };
  assert.equal(full.status, "failed");
  assert.equal(compactStatus, "failed");
  assert.equal(compact.runVersion, full.run.runVersion);
  assert.equal(compact.currentInstance, full.run.currentInstance);
  assert.deepEqual(compact.availableCommands, full.run.availableCommands);
  assert.deepEqual(compact.nodeContract, full.run.nodeContract);
  assert.ok(compact.availableCommands.some(command => JSON.stringify(command) === JSON.stringify(rerunCommand)));
  assert.deepEqual(compact.nodeContract.rerun, { required: [], exampleInput: {} });
  assert.ok(compact.nodeContract.exampleInput.jobs.length);
  assert.deepEqual(completed.failureReplay, broken.failure);
  for (const conflict of [completed.failureCollision, completed.rerunCollision]) assert.match(conflict, /opId|operation ID/i);
  assert.match(completed.oldVersion, /Workflow or project changed/);
  assert.match(completed.oldGuards, /Workflow or project changed/);
  for (const error of completed.injected) assert.match(error, /Unexpected workflow field|unknown workflow operation/i);
  assert.match(completed.expiredG1, /G1.*frozen layout/);
  assert.ok(!completed.expired.run.availableCommands.some(command => command.action === "rerun"));
  assert.equal(completed.expired.run.nodeContract.rerun, undefined);
  assert.equal(failedRow.execution.attempt, undefined);
  assert.equal(ready.run.runVersion, full.run.runVersion + 1);
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.delta.changedNodes, [{ id: "build.shell", status: "ready", attempt: 1 }]);
  assert.deepEqual(completed.rerunReplay, ready);
  assert.deepEqual(readyRow.run.artifacts, failedRow.run.artifacts);
  assert.deepEqual(readyRow.run.replication, failedRow.run.replication);
  assert.deepEqual(readyRow.execution, failedRow.execution);
  assert.deepEqual(completed.afterRerun, broken.expanded);
  assert.equal(completed.built.run.runVersion, ready.run.runVersion + 2);
  assert.equal(completed.built.run.nodes["build.shell"].attempt, 2);
  assert.deepEqual(completed.gate.replicationProgress.next, { action: "approve", input: { operation: "G2" } });
  assert.equal(completed.narrowed.stopReason.code, "write_scope");
  assert.ok(!completed.narrowed.run.availableCommands.some(command => command.operation === "G2"));
  assert.match(completed.expiredScope, /Workflow or project changed/);
  assert.match(completed.currentScope, /scope|range|selection/i);
  assert.equal(completed.unchanged, true);
  assert.equal(completed.done.status, "succeeded");
  assert.deepEqual(completed.replay, completed.done);
  assert.equal(completed.saved.execution.history.length, 2);
  assert.deepEqual(completed.authors, ["agent", "agent"]);
  assert.deepEqual(completed.saved.execution.history.map(entry => [entry.approval.basis, entry.approval.caller]),
    [["layout", "user"], ["structural", "provider"]]);
  const { acceptance, evidence, referenceApproval, layoutApproval, camera, additionalCameras } = completed.saved.run.replication;
  assert.equal(referenceApproval.actorId, "workflow-auto");
  assert.equal(referenceApproval.caller, "provider");
  assert.deepEqual(referenceApproval.actor, { kind: "system", actorId: "workflow-auto" });
  assert.deepEqual(layoutApproval.approvedBy, referenceApproval.actor);
  assert.equal(camera.refId, assets[0].refId);
  assert.deepEqual(additionalCameras.map(pose => pose.refId), [assets[1].refId]);
  assert.deepEqual(completed.done.run.replicationAcceptance, acceptance);
  assert.deepEqual(completed.review.acceptance, acceptance);
  assert.equal(acceptance.basis, "structural");
  assert.deepEqual(acceptance.actor, referenceApproval.actor);
  assert.equal(acceptance.candidateId, completed.saved.execution.accepted["review.g2"].candidateId);
  assert.deepEqual(acceptance.hashes, evidence.receipt.hashes);
  assert.equal(Object.values(acceptance.hashes).filter(hash => /^[a-f0-9]{64}$/u.test(hash)).length, 4);
  for (const row of evidence.receipt.items) {
    assert.deepEqual(row.observed, { kind: "unknown" });
    assert.equal(row.verdict, "unknown");
    assert.equal(row.candBoxSource, "full-panel");
  }
  assert.equal(completed.review.items[0].evidence.candBox, undefined);
  assert.equal(completed.scene.scopeLock.baseMarker, completed.saved.strictShell.marker);

  await page.evaluate(() => reload());
  const followed = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const db = await openProjectDatabase();
    const put = row => new Promise((resolve, reject) => {
      const tx = db.transaction("workflowRuns", "readwrite");
      tx.objectStore("workflowRuns").put(row);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const saved = await libraryStorage().get("workflowRuns", read().projectId);
    const reloadedReview = await invoke("workflow.get", { review: { scopeId: "root" } });
    const reloadedLock = scene().scopeLock;
    const changed = structuredClone(saved);
    changed.run.replication.acceptance.hashes.cameraHash = "0".repeat(64);
    await put(changed);
    const graph = replicaFitoutGraph();
    const tampered = await step("review.g2", "configure", { graph }, "user").then(() => "", error => error.message);
    await put(saved);
    const rollbackForbidden = (await step("review.g2", "rollback", {}, "provider")).error.message;
    const rollback = await args("review.g2", "rollback", {});
    const rolled = await invoke("workflow.step", rollback, "user");
    const replay = await invoke("workflow.step", rollback, "user");
    return { reloadedReview, reloadedLock, tampered, rollbackForbidden, rolled, replay, live: scene(), run: await persisted() };
  });
  assert.deepEqual(followed.reloadedReview.acceptance, acceptance);
  assert.deepEqual(followed.reloadedLock, completed.scene.scopeLock);
  assert.match(followed.tampered, /current shell committed by G2|G2 receipt/);
  assert.match(followed.rollbackForbidden, /Studio user/);
  assert.deepEqual(followed.replay, followed.rolled);
  assert.equal(followed.run.replication.acceptance, undefined);
  assert.equal(followed.run.replication.evidence, undefined);
  assert.equal(followed.live.scopeLock, undefined);
});

test("an agent retries a failed human-mode inspection without acquiring any approval authority", async t => {
  const { page } = await sandbox(t);
  await page.evaluate(async () => {
    await seed({ width: 12, height: 12, length: 12 }, true, []);
    await create(replicaFitoutGraph(), { humanApproval: true });
  });
  const assets = await photos(page);
  const result = await page.evaluate(async assets => {
    const { prepareReplicationReferenceInput } = await import("/src/workflowReplicationInputs.ts");
    const { automaticReplicationCameras } = await import("/src/workflowReplicationCameras.ts");
    const deny = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    const reference = prepareReplicationReferenceInput(assets);
    await step("ref.photo", "configure", reference);
    const g0 = await deny(step("ref.photo", "approve", { operation: "G0" }, "provider"));
    await step("ref.photo", "approve", { operation: "G0" }, "user");
    await example("plan.brief");
    await example("palette.roles");
    const macro = { front: "+z", storeys: [], guides: [{ guideId: "tower", kind: "mass", name: "Tower",
      boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 5, y: 7, z: 5 } }] }] };
    await step("plan.macro", "execute", { macro });
    const g1 = await deny(step("plan.macro", "approve", { operation: "G1" }, "provider"));
    const cameras = automaticReplicationCameras(reference.pack, read().size, {});
    await step("plan.macro", "approve", { operation: "G1", ...cameras, budgets: [], confirmExpansion: false }, "user");
    await step("build.shell", "execute", {
      jobs: [{ partId: "tower-stone", guideId: "tower", code: 'voxel.box(2,0,2,5,7,5,"stone")' }],
    });
    const before = await persisted();
    const head = read();
    const OriginalWorker = window.Worker;
    const UnavailableWorker = class extends OriginalWorker {
      constructor(url, options) {
        if (String(url).includes("workflowInspection.worker")) throw new Error("Inspection worker unavailable. " + "x".repeat(1400));
        super(url, options);
      }
    };
    const failInspection = async compact => {
      window.Worker = UnavailableWorker;
      try { return await invoke("workflow.step", { ...await args("review.g2", "execute", {}), compact }, "provider"); }
      finally { window.Worker = OriginalWorker; }
    };
    const failed = await failInspection(false);
    const discovered = (await invoke("workflow.get", {}, "provider")).run;
    const interior = await deny(step("plan.rooms", "execute", {}, "provider"));
    const ready = await step("review.g2", "rerun", {}, "provider");
    const compactFailure = await failInspection(true);
    const compactReady = await step("review.g2", "rerun", {}, "provider");
    await step("review.g2", "execute", {}, "provider");
    const pending = await persisted();
    const g2 = await deny(step("review.g2", "approve", { operation: "G2" }, "provider"));
    return { g0, g1, g2, before, failed, discovered, interior, ready, compactFailure, compactReady, pending, head, after: read() };
  }, assets);
  for (const error of [result.g0, result.g1, result.g2]) assert.match(error, /trusted human decision/);
  assert.equal(result.failed.status, "failed");
  assert.equal(result.failed.inputError.message, "Inspection worker unavailable. " + "x".repeat(1400));
  assert.deepEqual(result.failed.inputError.recovery, { retryable: true, next: "rerun_then_execute",
    expectedRunVersion: result.failed.run.runVersion, opId: "new" });
  assert.equal(result.discovered.runVersion, result.before.runVersion + 2);
  assert.ok(result.discovered.availableCommands.some(({ nodeId, action }) => nodeId === "review.g2" && action === "rerun"));
  assert.deepEqual(result.discovered.nodeContract.rerun, { required: [], exampleInput: {} });
  assert.deepEqual(result.discovered.nodeContract.exampleInput, {});
  assert.match(result.interior, /current G2 receipt and its approved shell lock/);
  assert.equal(result.ready.run.runVersion, result.discovered.runVersion + 1);
  assert.equal(result.ready.run.nodes["review.g2"].attempt, 1);
  assert.equal(result.compactFailure.status, "failed");
  assert.match(result.compactFailure.inputError.message, /^Inspection worker unavailable\. x+$/);
  assert.deepEqual(result.compactFailure.run.nodeContract.rerun, { required: [], exampleInput: {} });
  assert.equal(result.compactReady.run.nodes["review.g2"].attempt, 2);
  assert.equal(result.pending.nodes["review.g2"].attempt, 3);
  assert.equal(result.pending.nodes["review.g2"].status, "awaiting_review");
  const { candidate } = result.before.artifacts["build.shell"];
  assert.deepEqual(result.pending.artifacts["build.shell"].candidate, candidate);
  assert.equal(result.pending.artifacts["review.g2"].report.candidateId, candidate.candidateId);
  assert.deepEqual(result.after, result.head);
});

test("automatic strict repairs isolate G1 guides, recheck the same G2 candidate and continue into a cold interior", async t => {
  const { context, page } = await sandbox(t);
  await page.evaluate(async () => {
    await seed({ width: 8, height: 8, length: 8 }, true, []);
    await create(strictPhotoGraph());
  });
  const observer = await openPage(context);
  await page.exposeFunction("holdPublishedReview", node => publishReview(observer, node));
  await page.exposeFunction("checkSupersededReview", async version => {
    t.diagnostic(JSON.stringify(await assertReviewChanged(observer, version)));
  });
  const { points, file } = await calibrationPhoto(page);
  const assets = await photos(page, file.buffer.toString("base64"));
  const core = viteFsUrl(new URL("../../packages/core/src/workflowReplicationProjection.ts", import.meta.url));
  const prepared = await page.evaluate(async ({ assets, points, core }) => {
    const { assetReference, prepareReplicationReferenceInput } = await import("/src/workflowReplicationInputs.ts");
    const { measureReplicationCamera } = await import(core);
    const point = (x, y, z) => ({ x, y, z });
    const box = (x, y, z, X, Y, Z) => ({ min: point(x, y, z), max: point(X, Y, Z) });
    const front = assetReference(assets[0], "+z");
    const datum = { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1.5 };
    const camera = { refId: front.refId, eye: point(18, 12, 37), target: point(6, 3.75, 4.5), fov: 38, referenceBaseline: 0.9,
      anchors: points.map((reference, i) => ({ anchorId: "corner-" + i, reference,
        world: point((i & 1) * 12, (i >> 1 & 1) * 7.5, (i >> 2 & 1) * 9) })) };
    const calibration = { modelMeters: point(8, 5, 6), camera, error: measureReplicationCamera(camera, front) };
    const fallback = prepareReplicationReferenceInput(assets, { datum }).pack.checklist;
    const budgets = [{ checkId: "tower", budget: { mode: "approximated", reason: "Square the tower to the voxel grid." } }];
    const reference = prepareReplicationReferenceInput(assets, { datum, calibrations: [calibration], budgets, checklist: [...fallback,
      { checkId: "tower", label: "Tower height", priority: "P0", layer: "layout", refId: front.refId, refBox: front.crop,
        expected: { kind: "ratio", value: 2, tolerance: 0.1 }, guideIds: ["tower"], geometry: { kind: "towerRatio", tower: "tower" } }] });
    await step("ref.photo", "configure", reference);
    await step("ref.photo", "approve", { operation: "G0" });
    await example("plan.brief");
    await example("palette.roles");
    const macro = { front: "+z", storeys: [], guides: [
      { guideId: "annex", kind: "mass", name: "Interior exhibit", boxes: [box(6, 0, 4, 8, 3, 5)] },
      { guideId: "tower", kind: "mass", name: "Tower", boxes: [box(2, 0, 2, 5, 5, 5)] },
      { guideId: "stairs", kind: "stair", name: "Stair", layoutFeature: "stair_edge", boxes: [box(7, 0, 3, 9, 4, 3)] },
      { guideId: "cover", kind: "shell", name: "Stair cover", boxes: [box(9, 0, 3, 10, 4, 3)] },
    ] };
    const reject = promise => promise.then(() => "", error => error.message);
    const advance = async () => {
      const { nodeId, next } = (await readRun()).run.replicationProgress;
      return step(nodeId, next.action, next.input, "provider");
    };
    await step("plan.macro", "execute", { macro });
    const layoutFailed = (await readRun()).run;
    const g1Forgery = await reject(step("plan.macro", "rerun", { operation: "repair", checkId: "tower", guideIds: ["cover"] }));
    const g1Version = await holdPublishedReview("plan.macro");
    const g1Started = await advance();
    await checkSupersededReview(g1Version);
    macro.guides[1].boxes[0].max.y = 7;
    await step("plan.macro", "execute", { macro });
    await advance();
    const frozen = (await persisted()).replication;
    const tower = { guideId: "tower", partId: "tower-stone", code: 'voxel.box(2,0,2,5,7,5,"bricks")' };
    const stairs = { guideId: "stairs", partId: "stone-stair",
      code: 'voxel.block(8,0,3,"stone"); voxel.block(8,1,3,"minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]"); voxel.box(9,0,3,9,1,3,"stone");' };
    const cover = { guideId: "cover", partId: "stair-cover",
      code: 'voxel.box(10,0,3,10,3,3,"bricks"); voxel.block(9,3,3,"bricks");' };
    await step("build.shell", "execute", { jobs: [tower, stairs, cover] });
    const before = await fullStep("review.g2");
    const candidateId = before.run.artifacts["review.g2"].report.candidateId;
    const hard = (await readRun()).run;
    const healthyRerunDenied = await reject(step("review.g2", "rerun", {}));
    const priorRead = host.read;
    host.read = () => ({ ...priorRead(), templateDataVersion: 3955 });
    const staleResources = (await readRun()).run;
    const g2Version = await holdPublishedReview("review.g2");
    await advance();
    await checkSupersededReview(g2Version);
    const restarted = await persisted();
    const reinspected = await fullStep("review.g2");
    const repaired = await advance();
    const visible = (await persisted()).replication;
    await step("build.shell", "execute", { jobs: [
      { ...stairs, code: stairs.code + 'voxel.block(7,0,3,"stone");' },
      { ...cover, code: 'voxel.box(10,0,3,10,3,3,"bricks");' },
    ] });
    const clean = await fullStep("review.g2");
    const accepted = await advance();
    return { camera, budgets, layoutFailed, g1Forgery, g1Started, frozen, hard, healthyRerunDenied, staleResources, candidateId,
      restarted, reinspected, repaired, visible, clean, accepted };
  }, { assets, points, core });
  assert.deepEqual(prepared.layoutFailed.replicationProgress.next, { action: "rerun", input: { operation: "repair", checkId: "tower" } });
  assert.ok(prepared.layoutFailed.availableCommands.some(command => command.operation === "repair"));
  assert.match(prepared.g1Forgery, /unknown field/);
  assert.deepEqual(prepared.g1Started.run.nodes["plan.macro"].staleGuideIds, ["tower"]);
  assert.deepEqual(prepared.frozen.camera, prepared.camera);
  assert.equal(prepared.frozen.additionalCameras[0].refId, assets[1].refId);
  assert.equal(prepared.frozen.additionalCameras[0].anchors.length, 0);
  assert.deepEqual(prepared.frozen.budgets, prepared.budgets);
  assert.deepEqual(prepared.frozen.layoutApproval.confirmedApproximationCheckIds, ["tower"]);
  assert.deepEqual(prepared.hard.replicationProgress.next, { action: "rerun", input: { operation: "repair", rule: "stair_headroom" } });
  assert.match(prepared.healthyRerunDenied, /does not require same-candidate/);
  assert.deepEqual(prepared.staleResources.replicationProgress.next, { action: "rerun", input: {} });
  assert.equal(prepared.staleResources.replicationProgress.reason.code, "inspection_resources_changed");
  assert.equal(prepared.restarted.currentInstance, "review.g2");
  assert.equal(prepared.restarted.artifacts["build.shell"].candidate.candidateId, prepared.candidateId);
  assert.equal(prepared.restarted.artifacts["review.g2"], undefined);
  assert.equal(prepared.restarted.replication.reinspection.rounds, 1);
  assert.equal(prepared.reinspected.run.artifacts["review.g2"].report.candidateId, prepared.candidateId);
  assert.deepEqual(prepared.repaired.run.nodes["build.shell"].stalePartIds, ["stair-cover", "stone-stair"]);
  assert.equal(prepared.visible.inspectionRetries.stair_headroom.automaticRounds, 1);
  assert.notEqual(prepared.clean.run.artifacts["review.g2"].report.candidateId, prepared.candidateId);
  assert.equal(prepared.accepted.run.replicationAcceptance.basis, "structural");

  const cold = await openPage(context);
  const extended = await cold.evaluate(async () => {
    await reload();
    const saved = await persisted();
    const next = await step("review.g2", "configure", { graph: replicaFitoutGraph() }, "user");
    const shell = scene().shellLock;
    const interior = { baseMarker: shell.baseMarker, entry: { x: 7, y: 1, z: 5 },
      guides: [{ guideId: "gallery", parentId: "annex", kind: "room", name: "Gallery",
        boxes: [{ min: { x: 6, y: 0, z: 4 }, max: { x: 8, y: 3, z: 5 } }] }],
      portals: [{ portalId: "exit", from: "gallery", to: "outside", facing: "+z", position: { x: 7, y: 1, z: 5 } }],
      clearances: [], mechanicalAxes: [], permits: [] };
    const continued = await driveWorkflow({ caller: "provider", resolveInput: ({ nodeId, commands }) => {
      const command = commands.find(command => command.action === "execute");
      if (nodeId === "plan.rooms") return { command, input: { interior } };
      if (nodeId === "build.interior") return { command, input: { jobs: [{ partId: "gallery-display", guideId: "gallery",
        code: 'voxel.block(6,0,4,"minecraft:oak_planks")' }] } };
    } });
    return { saved, next, continued, shell: scene().shellLock, scopeLock: scene().scopeLock, ownership: scene().ownership };
  });
  assert.equal(extended.next.run.currentInstance, "plan.rooms");
  assert.equal(extended.continued.result.reason, "completed", JSON.stringify(extended.continued.result));
  assert.deepEqual(extended.continued.writes.map(({ nodeId, action }) => [nodeId, action]),
    [["plan.rooms", "execute"], ["build.interior", "execute"], ["review.interior", "execute"], ["review.interior", "approve"]]);
  assert.deepEqual(extended.continued.result.state.run.replicationAcceptance, extended.saved.replication.acceptance);
  assert.deepEqual(extended.continued.result.state.run.artifacts["review.interior"].approval.actor,
    extended.saved.replication.acceptance.actor);
  assert.ok(extended.ownership.some(part => part.partId === "gallery-display"));
  assert.equal(extended.shell.baseMarker, extended.saved.baseMarker);
  assert.equal(extended.scopeLock.baseMarker, extended.saved.baseMarker);
});
